"""Cron 中文描述、自然语言调度解析与并行子代理任务看板聚合。

调度计算全部复用 modules/proactive_dots.py 的真实 Cron 引擎与校验逻辑，本模块只做
可视化描述、时区换算与结果包装，绝不另建一套可能与调度器冲突的 Cron 引擎。
看板聚合仅以只读方式查询现有 subagent_runs 表，不新增字段、不修改表结构。
"""

from __future__ import annotations

import datetime
import json
import math
import re
import time
import unicodedata
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from . import config
from . import proactive_dots
from .proactive_dots import VALID_SCHEDULE_KINDS, validate_and_compute_next_run
from .subagent_activity import summarize_subagent_activity

# 默认展示时区与预览次数上限（与前端下拉取值保持一致）
DEFAULT_TZ_NAME = "Asia/Shanghai"
MIN_PREVIEW_COUNT = 1
MAX_PREVIEW_COUNT = 10

# 看板单次读取的最大记录条数，避免超大线程拖垮接口
MAX_BOARD_LIMIT = 500

# 中文星期名称，索引与标准 Cron 的星期编号一致（周日为 0）
WEEKDAY_ZH = ("周日", "周一", "周二", "周三", "周四", "周五", "周六")

# 中文数字字符集与逐字映射
_CN_DIGITS = {
    "零": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_CN_NUM_CHARS = "零一二三四五六七八九十两"


# ---------------------------------------------------------------------------
# 通用小工具
# ---------------------------------------------------------------------------


def _compact_numbers(values: set[int] | list[int]) -> str:
    """把整数集合压缩成「1-3、5、8-9」形式的紧凑文本。"""
    ordered = sorted({int(item) for item in values})
    if not ordered:
        return ""
    groups: list[str] = []
    start = prev = ordered[0]
    for value in ordered[1:]:
        if value == prev + 1:
            prev = value
            continue
        groups.append(f"{start}-{prev}" if prev > start else str(start))
        start = prev = value
    groups.append(f"{start}-{prev}" if prev > start else str(start))
    return "、".join(groups)


def _step_value(token: str) -> tuple[str, int] | None:
    """识别「*/N」或「a/N」步长写法，返回（起始段，步长）。"""
    match = re.fullmatch(r"(\*|\d+)/(\d+)", str(token or "").strip())
    if not match:
        return None
    step = int(match.group(2))
    return (match.group(1), step) if step > 0 else None


def _parse_cron_fields(expr: str) -> tuple[dict[str, Any], list[str]]:
    """复用 proactive_dots 的字段解析器校验标准 5 段 Cron，返回字段集合与原始分段。"""
    parts = str(expr or "").strip().split()
    if len(parts) != 5:
        raise ValueError("Cron 表达式必须为标准 5 段格式：分 时 日 月 周")
    min_set, _ = proactive_dots._parse_cron_field(parts[0], 0, 59, "分钟")
    hour_set, _ = proactive_dots._parse_cron_field(parts[1], 0, 23, "小时")
    dom_set, dom_star = proactive_dots._parse_cron_field(parts[2], 1, 31, "日期")
    month_set, month_star = proactive_dots._parse_cron_field(parts[3], 1, 12, "月份")
    dow_set, dow_star = proactive_dots._parse_cron_field(parts[4], 0, 7, "星期", is_weekday=True)
    fields = dict(
        min_set=min_set,
        hour_set=hour_set,
        dom_set=dom_set,
        dom_star=dom_star,
        month_set=month_set,
        month_star=month_star,
        dow_set=dow_set,
        dow_star=dow_star,
    )
    return fields, parts


def _time_combinations(min_set: set[int], hour_set: set[int], limit: int = 12) -> list[str]:
    """把「分钟 × 小时」展开为 HH:MM 列表，超出上限时返回空表示不适合逐项罗列。"""
    if len(min_set) * len(hour_set) > limit:
        return []
    return [f"{hour:02d}:{minute:02d}" for hour in sorted(hour_set) for minute in sorted(min_set)]


def _day_label(fields: dict[str, Any]) -> str:
    """根据日/月/星期字段生成「工作日 / 每周一 / 每月 1 号」等中文日期前缀。"""
    dom_set = fields["dom_set"]
    dow_set = fields["dow_set"]
    dom_star = fields["dom_star"]
    dow_star = fields["dow_star"]
    month_star = fields["month_star"]

    month_prefix = "" if month_star else f"每年 {_compact_numbers(fields['month_set'])} 月 "

    if not dow_star and dom_star:
        if dow_set == {1, 2, 3, 4, 5}:
            day = "工作日"
        elif dow_set == {0, 6}:
            day = "周末"
        elif len(dow_set) == 1:
            day = "每" + WEEKDAY_ZH[next(iter(dow_set))]
        else:
            day = "每" + "、".join(WEEKDAY_ZH[value] for value in sorted(dow_set))
    elif not dom_star and dow_star:
        days = _compact_numbers(dom_set)
        day = f"{days} 号" if month_prefix else f"每月 {days} 号"
    elif not dom_star and not dow_star:
        # 与 proactive_dots 保持一致：日与星期同时受限时按「或」匹配
        days = _compact_numbers(dom_set)
        weekdays = "、".join(WEEKDAY_ZH[value] for value in sorted(dow_set))
        day = f"{days} 号或每{weekdays}" if month_prefix else f"每月 {days} 号或每{weekdays}"
    else:
        day = "每天"
    return month_prefix + day


def _fallback_description(fields: dict[str, Any], parts: list[str]) -> str:
    """无法归入常见模式时，给出逐字段的可读说明。"""
    def text(values: set[int], unit: str) -> str:
        return f"{_compact_numbers(values)}{unit}"

    weekday_text = "不限星期" if fields["dow_star"] else "、".join(
        WEEKDAY_ZH[value] for value in sorted(fields["dow_set"])
    )
    return (
        "自定义 Cron（"
        f"分钟 {parts[0]}→{text(fields['min_set'], ' 分')}；"
        f"小时 {parts[1]}→{text(fields['hour_set'], ' 点')}；"
        f"日期 {parts[2]}→{'每天' if fields['dom_star'] else text(fields['dom_set'], ' 号')}；"
        f"月份 {parts[3]}→{'全年' if fields['month_star'] else text(fields['month_set'], ' 月')}；"
        f"星期 {parts[4]}→{weekday_text}）"
    )


def describe_cron_zh(expr: str) -> str:
    """把标准 5 字段 Cron 表达式翻译成清晰的中文说明。

    覆盖每 N 分钟、每小时第 M 分、每 N 小时、每天 HH:MM、工作日 / 周末 HH:MM、
    每周几 HH:MM、每月几号 HH:MM 等常见模式；其余组合输出逐字段可读说明。
    表达式非法时抛出 ValueError（消息直接来自 proactive_dots 的校验器）。
    """
    fields, parts = _parse_cron_fields(expr)
    minute_tok, hour_tok = parts[0], parts[1]
    minute_step = _step_value(minute_tok)
    hour_step = _step_value(hour_tok)
    every_day = fields["dom_star"] and fields["month_star"] and fields["dow_star"]

    # 模式一：全天范围内每 N 分钟（*/N 与 0/N 在引擎中等价）
    if every_day and hour_tok == "*" and minute_step and minute_step[0] in ("*", "0"):
        return f"每 {minute_step[1]} 分钟"

    # 模式二：每小时的第 M 分
    if every_day and hour_tok == "*":
        if minute_tok == "*":
            return "每分钟"
        if len(fields["min_set"]) == 1:
            minute = next(iter(fields["min_set"]))
            return "每小时整点" if minute == 0 else f"每小时第 {minute} 分"
        return f"每小时的第 {_compact_numbers(fields['min_set'])} 分"

    # 模式三：每 N 小时的第 M 分
    if every_day and hour_step:
        if len(fields["min_set"]) == 1:
            return f"每 {hour_step[1]} 小时的第 {next(iter(fields['min_set'])):02d} 分"
        return f"每 {hour_step[1]} 小时的第 {_compact_numbers(fields['min_set'])} 分"

    # 模式四：常规的 每天 / 工作日 / 每周几 / 每月几号 + HH:MM
    times = _time_combinations(fields["min_set"], fields["hour_set"])
    if times:
        return f"{_day_label(fields)} {'、'.join(times)}"

    return _fallback_description(fields, parts)


# ---------------------------------------------------------------------------
# 时区换算：让 proactive_dots 的“系统本地时间”算法按目标时区计算
# ---------------------------------------------------------------------------


def _resolve_tz(tz_name: str | None) -> tuple[str, ZoneInfo]:
    """校验并解析 IANA 时区名称；空值使用统一应用时区。"""
    label = str(tz_name or "").strip() or config.get_timezone_name()
    try:
        return label, ZoneInfo(label)
    except (ZoneInfoNotFoundError, ValueError, TypeError) as exc:
        raise ValueError(
            f"无效的时区名称：{label}（请使用 IANA 时区，如 Asia/Shanghai）"
        ) from exc


def _tz_offset_seconds(tz: ZoneInfo, ts: float) -> float:
    """计算目标时区相对系统本地时区的偏移秒数。"""
    target_offset = datetime.datetime.fromtimestamp(ts, tz).utcoffset()
    local_offset = datetime.datetime.fromtimestamp(ts).astimezone().utcoffset()
    return (target_offset or datetime.timedelta(0)).total_seconds() - (
        local_offset or datetime.timedelta(0)
    ).total_seconds()


def _inner_to_real(inner_ts: float, tz: ZoneInfo, near_ts: float) -> float:
    """把按目标时区墙钟计算出的伪时间戳换算回真实 Unix 时间戳。

    proactive_dots 使用 datetime.fromtimestamp 读取系统本地墙钟，因此先平移基准时间，
    让引擎看到的墙钟等于目标时区墙钟；再把结果平移回去。两次迭代可覆盖夏令时切换。
    """
    real_ts = inner_ts - _tz_offset_seconds(tz, near_ts)
    return inner_ts - _tz_offset_seconds(tz, real_ts)


def _local_text(ts: float, tz: ZoneInfo) -> str:
    """把时间戳格式化为目标时区的「YYYY-MM-DD HH:MM 周X」。"""
    moment = datetime.datetime.fromtimestamp(ts, tz)
    return f"{moment:%Y-%m-%d %H:%M} {WEEKDAY_ZH[(moment.weekday() + 1) % 7]}"


def _iso_text(ts: float, tz: ZoneInfo) -> str:
    """把时间戳格式化为带时区偏移的 ISO 8601 文本。"""
    return datetime.datetime.fromtimestamp(ts, tz).isoformat(timespec="seconds")


def _as_int(value: Any, field: str) -> int:
    """把整数或纯数字字符串转换为 int，非法时抛出中文提示。"""
    if isinstance(value, bool):
        raise ValueError(f"{field} 必须为整数")
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value) or value != int(value):
            raise ValueError(f"{field} 必须为整数")
        return int(value)
    if isinstance(value, str) and re.fullmatch(r"[+-]?\d+", value.strip()):
        return int(value.strip())
    raise ValueError(f"{field} 必须为整数")


def _normalize_daily_time(value: Any) -> str:
    """把 9:00 / 09:00 统一成 proactive_dots 要求的 HH:MM。"""
    match = re.fullmatch(r"(\d{1,2}):(\d{2})", str(value or "").strip())
    if not match:
        raise ValueError("每日定时格式无效，请使用 24 小时制 HH:MM（如 09:00）")
    hour, minute = int(match.group(1)), int(match.group(2))
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError("每日定时时间超出范围，小时须为 00~23，分钟须为 00~59")
    return f"{hour:02d}:{minute:02d}"


def _normalize_run_at(value: Any, tz: ZoneInfo) -> str:
    """把单次触发参数转换为 proactive_dots 兼容的表达式（+Nm 或 Unix 时间戳）。"""
    if value is None or isinstance(value, bool):
        raise ValueError("单次调度需要提供 run_at（Unix 时间戳、ISO 时间文本或 +Nm）")
    if isinstance(value, (int, float)):
        stamp = float(value)
        if not math.isfinite(stamp):
            raise ValueError("单次调度时间戳数值无效")
        return str(int(stamp))

    raw = str(value).strip()
    if not raw:
        raise ValueError("单次调度需要提供 run_at（Unix 时间戳、ISO 时间文本或 +Nm）")
    if re.fullmatch(r"\+(\d+)[mM]", raw):
        return raw
    if re.fullmatch(r"[+-]?\d+(?:\.\d+)?", raw):
        return str(int(float(raw)))

    try:
        moment = datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError(
            "run_at 格式无效，请提供 Unix 秒级时间戳、ISO 时间文本（如 2026-03-02T09:00:00）或 +Nm"
        ) from exc
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=tz)
    return str(int(moment.timestamp()))


def _build_schedule_expr(
    kind: str,
    cron_expr: str,
    interval_minutes: Any,
    daily_time: str,
    run_at: Any,
    tz: ZoneInfo,
) -> str:
    """按调度类型组装 proactive_dots 使用的 schedule_expr。"""
    if kind == "cron":
        expr = str(cron_expr or "").strip()
        if not expr:
            raise ValueError("Cron 调度需要提供 cron_expr")
        return expr
    if kind == "interval":
        if interval_minutes is None or interval_minutes == "":
            raise ValueError("间隔调度需要提供 interval_minutes")
        return str(_as_int(interval_minutes, "interval_minutes"))
    if kind == "daily":
        return _normalize_daily_time(daily_time)
    return _normalize_run_at(run_at, tz)


def _human_desc_for(kind: str, expr: str, runs: list[dict[str, Any]]) -> str:
    """按调度类型生成中文说明，保持与预览结果一致。"""
    if kind == "cron":
        return describe_cron_zh(expr)
    if kind == "interval":
        return f"每 {expr} 分钟（自当前时刻起算）"
    if kind == "daily":
        return f"每天 {expr}"
    if runs:
        return f"单次运行 · {runs[0]['local_text']}"
    return "单次运行"


def preview_schedule_runs(
    schedule_kind: str,
    cron_expr: str = "",
    interval_minutes: Any = None,
    daily_time: str = "",
    run_at: Any = None,
    tz_name: str | None = None,
    count: int = 5,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """按 proactive_dots 的真实调度算法递推未来 count 次触发时间。

    返回 {ok, human_desc, timezone, next_runs:[{ts, iso, local_text}]}；
    任何非法参数都收敛为 {ok: False, error: '...'}，不向调用方抛异常。
    """
    try:
        tz_label, tz = _resolve_tz(tz_name)
        total = _as_int(count, "count")
        if not (MIN_PREVIEW_COUNT <= total <= MAX_PREVIEW_COUNT):
            raise ValueError(f"预览次数必须在 {MIN_PREVIEW_COUNT}~{MAX_PREVIEW_COUNT} 之间")

        kind = str(schedule_kind or "").strip().lower()
        if kind not in VALID_SCHEDULE_KINDS:
            raise ValueError(
                f"不支持的调度类型：{schedule_kind}（仅支持 interval、daily、cron、once）"
            )

        base = float(now_ts) if now_ts is not None else time.time()
        if not math.isfinite(base):
            raise ValueError("基准时间戳无效")

        expr = _build_schedule_expr(kind, cron_expr, interval_minutes, daily_time, run_at, tz)
        runs: list[dict[str, Any]] = []
        cursor = base

        for _ in range(total):
            if kind == "once":
                # 单次调度只存在一个触发时刻，绝对时间戳由引擎直接校验
                next_ts = validate_and_compute_next_run("once", expr, base_ts=base)
                real_ts = next_ts
            else:
                # 先把基准平移到目标时区墙钟，再复用按系统本地时间计算的引擎
                inner_base = cursor + _tz_offset_seconds(tz, cursor)
                inner_next = validate_and_compute_next_run(kind, expr, base_ts=inner_base)
                real_ts = _inner_to_real(inner_next, tz, cursor)
                cursor = real_ts

            runs.append(
                {
                    "ts": float(real_ts),
                    "iso": _iso_text(real_ts, tz),
                    "local_text": _local_text(real_ts, tz),
                }
            )
            if kind == "once":
                break

        return {
            "ok": True,
            "schedule_kind": kind,
            "schedule_expr": expr,
            "human_desc": _human_desc_for(kind, expr, runs),
            "timezone": tz_label,
            "next_runs": runs,
        }
    except (ValueError, TypeError) as exc:
        return {"ok": False, "error": str(exc)}


# ---------------------------------------------------------------------------
# 中文自然语言 → proactive_dots 调度字段
# ---------------------------------------------------------------------------

# 相对单次：「30分钟后」「2小时后执行」
_RE_RELATIVE_AFTER = re.compile(
    r"(?:(\d+)|([" + _CN_NUM_CHARS + r"]+))\s*(?:个)?\s*(分钟|分|小时|钟头)\s*(?:之)?后"
)
# 明天定时：「明天上午10点」「明天9点15分」
_RE_TOMORROW = re.compile(r"明天")
# 工作日：「工作日9点」「周一到周五18:30」
_RE_WORKDAY = re.compile(r"工作日|(?:周|星期|礼拜)[一二三四五]到(?:周|星期|礼拜)?[一二三四五]")
# 周末：「周末10点」「周六日10点」
_RE_WEEKEND = re.compile(r"周末|(?:周|星期|礼拜)六(?:日|天)?")
# 每周几：「每周一上午9点」「每周五17点半」
_RE_WEEKLY = re.compile(r"每?\s*(?:周|星期|礼拜)\s*([一二三四五六日天1-7])")
# 每月几号：「每月1号09:00」「每月15日 8点」
_RE_MONTHLY = re.compile(r"每\s*(?:个)?\s*月\s*(\d+)\s*[号日]")
# 每 N 分钟 / 每 N 小时（无「后」后缀）
_RE_EVERY_UNIT = re.compile(
    r"每\s*(?:个)?\s*(?:(\d+)|([" + _CN_NUM_CHARS + r"]+))\s*(?:个)?\s*(分钟|分|小时|钟头)"
)
# 每天 / 每日：「每天9点」「每日 8:30」
_RE_DAILY = re.compile(r"^(?:每天|每日|每晚|每早)")

_WEEKDAY_INDEX = {
    "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 0, "天": 0,
    "1": 1, "2": 2, "3": 3, "4": 4, "5": 5, "6": 6, "7": 0,
}

_CLOCK_PERIODS = ("凌晨", "早上", "上午", "中午", "下午", "傍晚", "晚上", "夜里")
_RE_CLOCK_COLON = re.compile(r"(\d{1,2})[:：](\d{1,2})")
_RE_CLOCK_POINT = re.compile(
    r"(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*"
    r"(\d{1,2}|[" + _CN_NUM_CHARS + r"]{1,3})\s*(?:点|时)\s*"
    r"(半|\d{1,2}|[" + _CN_NUM_CHARS + r"]{1,3})?"
)


def _cn_int(text: str) -> int | None:
    """解析阿拉伯数字或「十五 / 二十三 / 两」等中文数字。"""
    raw = str(text or "").strip()
    if not raw:
        return None
    if re.fullmatch(r"\d+", raw):
        return int(raw)
    if raw == "十":
        return 10
    if "十" in raw:
        left, _, right = raw.partition("十")
        tens = 1 if not left else _CN_DIGITS.get(left)
        ones = 0 if not right else _CN_DIGITS.get(right)
        if tens is None or ones is None:
            return None
        return tens * 10 + ones
    digits = [_CN_DIGITS.get(char) for char in raw]
    if any(item is None for item in digits):
        return None
    return int("".join(str(item) for item in digits))


def _apply_period(hour: int, period: str) -> int:
    """按「上午 / 下午 / 晚上」等时段词修正 12 小时制小时数。"""
    if period in ("下午", "傍晚", "中午") and hour < 12:
        return hour + 12 if not (period == "中午" and hour >= 11) else hour
    if period in ("晚上", "夜里"):
        if hour == 12:
            return 0
        return hour + 12 if hour < 12 else hour
    if period in ("凌晨", "早上", "上午") and hour == 12:
        return 0
    return hour


def _extract_clock(text: str) -> tuple[int, int] | None:
    """从中文文本中抽取（小时，分钟），支持 HH:MM、X点、X点半、X点Y分。"""
    colon = _RE_CLOCK_COLON.search(text)
    if colon:
        hour, minute = int(colon.group(1)), int(colon.group(2))
        if 0 <= hour <= 23 and 0 <= minute <= 59:
            return hour, minute
        raise ValueError("时间超出范围，小时须为 0~23，分钟须为 0~59")

    match = _RE_CLOCK_POINT.search(text)
    if not match:
        return None
    period = match.group(1) or ""
    hour = _cn_int(match.group(2))
    if hour is None:
        return None
    minute_part = match.group(3) or ""
    if minute_part == "半":
        minute = 30
    elif minute_part:
        minute = _cn_int(minute_part)
        if minute is None:
            return None
    else:
        minute = 0
    hour = _apply_period(hour, period)
    if not (0 <= hour <= 23 and 0 <= minute <= 59):
        raise ValueError("时间超出范围，小时须为 0~23，分钟须为 0~59")
    return hour, minute


def _require_clock(text: str, hint: str) -> tuple[int, int]:
    """强制抽取时间，缺失时给出针对性的中文提示。"""
    clock = _extract_clock(text)
    if clock is None:
        raise ValueError(f"未识别到具体时间：{hint}")
    return clock


def _match_schedule(text: str, tz: ZoneInfo, base_ts: float) -> tuple[str, str, str]:
    """把规范化后的中文文本解析成（调度类型，调度表达式，模式标识）。"""
    # 一、相对单次：「30分钟后」「2小时后」
    relative = _RE_RELATIVE_AFTER.search(text)
    if relative:
        amount = _cn_int(relative.group(1) or relative.group(2) or "")
        if not amount or amount <= 0:
            raise ValueError("相对延迟的数值必须为正整数")
        minutes = amount * 60 if relative.group(3) in ("小时", "钟头") else amount
        return "once", f"+{minutes}m", "once_relative"

    # 二、明天定时：「明天上午10点」
    if _RE_TOMORROW.search(text):
        hour, minute = _require_clock(text, "明天上午10点")
        now_local = datetime.datetime.fromtimestamp(base_ts, tz)
        target_date = now_local.date() + datetime.timedelta(days=1)
        target = datetime.datetime.combine(
            target_date,
            datetime.time(hour=hour, minute=minute),
            tzinfo=tz,
        )
        return "once", str(int(target.timestamp())), "once_tomorrow"

    # 三、工作日：「工作日9点」「周一到周五18:30」
    if _RE_WORKDAY.search(text):
        hour, minute = _require_clock(text, "工作日9点")
        return "cron", f"{minute} {hour} * * 1-5", "workday"

    # 四、周末：「周末10点」
    if _RE_WEEKEND.search(text):
        hour, minute = _require_clock(text, "周末10点")
        return "cron", f"{minute} {hour} * * 0,6", "weekend"

    # 五、每月几号：「每月1号09:00」
    monthly = _RE_MONTHLY.search(text)
    if monthly:
        day = int(monthly.group(1))
        if not (1 <= day <= 31):
            raise ValueError("每月日期必须在 1~31 号之间")
        hour, minute = _require_clock(text, "每月1号09:00")
        return "cron", f"{minute} {hour} {day} * *", "monthly"

    # 六、每周几：「每周一上午9点」「每周五17点半」
    weekly = _RE_WEEKLY.search(text)
    if weekly:
        weekday = _WEEKDAY_INDEX.get(weekly.group(1))
        if weekday is None:
            raise ValueError(f"无法识别的星期：{weekly.group(1)}")
        hour, minute = _require_clock(text, "每周一上午9点")
        return "cron", f"{minute} {hour} * * {weekday}", "weekly"

    # 七、每 N 分钟 / 每 N 小时
    every = _RE_EVERY_UNIT.search(text)
    if every:
        amount = _cn_int(every.group(1) or every.group(2) or "")
        if not amount or amount <= 0:
            raise ValueError("重复周期的数值必须为正整数")
        minutes = amount * 60 if every.group(3) in ("小时", "钟头") else amount
        return "interval", str(minutes), "interval"

    # 八、每天定时：「每天9点」「每天早上8:30」
    if _RE_DAILY.search(text):
        hour, minute = _require_clock(text, "每天9点")
        return "daily", f"{hour:02d}:{minute:02d}", "daily"

    raise ValueError(
        "未识别的调度表达，支持示例：每15分钟 / 每2小时 / 每天9点 / 每天早上8:30 / "
        "工作日9点 / 周一到周五18:30 / 每周一上午9点 / 每周五17点半 / 每月1号09:00 / "
        "30分钟后 / 2小时后 / 明天上午10点"
    )


def parse_natural_schedule_zh(
    text: str,
    tz_name: str | None = None,
    now_ts: float | None = None,
) -> dict[str, Any]:
    """把中文自然语言解析为 proactive_dots 兼容的调度字段，并附带未来触发预览。

    成功返回 {ok, text, pattern, schedule_kind, schedule_expr, human_desc, timezone, next_runs}；
    解析失败或调度参数非法时返回 {ok: False, error: '...'}。
    """
    try:
        _, tz = _resolve_tz(tz_name)
        base = float(now_ts) if now_ts is not None else time.time()
        if not math.isfinite(base):
            raise ValueError("基准时间戳无效")

        # 全角转半角并去除空白，避免「每 1 5 分钟」之类的输入干扰匹配
        normalized = unicodedata.normalize("NFKC", str(text or ""))
        normalized = re.sub(r"\s+", "", normalized)
        if not normalized:
            raise ValueError("调度描述不能为空")

        kind, expr, pattern = _match_schedule(normalized, tz, base)
        preview = preview_schedule_runs(
            kind,
            cron_expr=expr if kind == "cron" else "",
            interval_minutes=expr if kind == "interval" else None,
            daily_time=expr if kind == "daily" else "",
            run_at=expr if kind == "once" else None,
            tz_name=tz_name,
            now_ts=base,
        )
        if not preview.get("ok"):
            return {"ok": False, "error": preview.get("error", "调度参数校验失败")}

        return {
            "ok": True,
            "text": str(text or "").strip(),
            "pattern": pattern,
            "schedule_kind": kind,
            "schedule_expr": expr,
            "human_desc": preview["human_desc"],
            "timezone": preview["timezone"],
            "next_runs": preview["next_runs"],
        }
    except (ValueError, TypeError) as exc:
        return {"ok": False, "error": str(exc)}


# ---------------------------------------------------------------------------
# 常用 Cron 一键模板
# ---------------------------------------------------------------------------

_PRESET_DEFS = (
    {"id": "every_30m", "label": "每 30 分钟", "expr": "*/30 * * * *"},
    {"id": "hourly", "label": "每小时整点", "expr": "0 * * * *"},
    {"id": "daily_0900", "label": "每天 09:00", "expr": "0 9 * * *"},
    {"id": "workday_0900", "label": "工作日 09:00", "expr": "0 9 * * 1-5"},
    {"id": "workday_1830", "label": "工作日 18:30", "expr": "30 18 * * 1-5"},
    {"id": "monday_0900", "label": "每周一 09:00", "expr": "0 9 * * 1"},
    {"id": "friday_1730", "label": "每周五 17:30", "expr": "30 17 * * 5"},
    {"id": "monthly_1st_0900", "label": "每月 1 日 09:00", "expr": "0 9 1 * *"},
)

# 8 个常用一键 Cron 模板，desc 由同一描述器生成，保证与预览文案一致
CRON_PRESETS: list[dict[str, str]] = [
    {**item, "desc": describe_cron_zh(item["expr"])} for item in _PRESET_DEFS
]


# ---------------------------------------------------------------------------
# 并行子代理任务看板（只读聚合 subagent_runs）
# ---------------------------------------------------------------------------

# 仅读取看板所需列；所有 JSON 列先做 json_valid 判断，避免脏数据导致查询报错
_BOARD_SQL = """
    SELECT r.id, r.parent_run_id, r.depth, r.harness, r.harness_name, r.model, r.effort,
           r.round_index, r.max_rounds, r.task_kind, r.status, r.task, r.routing_reason,
           CASE WHEN json_valid(r.changed_files_json)
                THEN json_array_length(r.changed_files_json) ELSE 0 END AS changed_files_count,
           CASE WHEN json_valid(r.changed_files_json)
                THEN r.changed_files_json ELSE '[]' END AS changed_files_json,
           r.change_summary, r.error_text, r.stage_metrics_json,
           r.tool_count, r.duration_ms, r.cost_usd, r.created_at, r.finished_at,
           CASE WHEN json_valid(r.tool_events_json) AND json_array_length(r.tool_events_json) > 0
                THEN json_remove(json_extract(r.tool_events_json,
                     '$[' || (json_array_length(r.tool_events_json) - 1) || ']'), '$.output')
                ELSE '' END AS _act_last_tool_json,
           length(r.thinking) AS _act_thinking_len,
           substr(r.thinking, -240) AS _act_thinking_tail,
           length(r.content) AS _act_content_len,
           substr(r.content, 1, 240) AS _act_content_head,
           substr(r.content, -240) AS _act_content_tail
    FROM subagent_runs r
    WHERE r.thread_id = ?
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ?
"""

# 数据库状态 → 看板泳道
_LANE_BY_STATUS = {
    "running": "running",
    "queued": "running",
    "done": "completed",
    "error": "failed",
    "cancelled": "failed",
    "interrupted": "failed",
}

_LANE_ORDER = ("running", "needs_review", "completed", "failed")


def _json_list(raw: Any) -> list[str]:
    """安全解析 JSON 字符串数组，异常时回退为空列表。"""
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return []
    if not isinstance(value, list):
        return []
    return [str(item) for item in value if isinstance(item, str) and item]


def _json_obj(raw: Any) -> dict[str, Any]:
    """安全解析 JSON 对象，异常时回退为空字典。"""
    try:
        value = json.loads(raw) if isinstance(raw, str) else raw
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _single_line(value: Any, limit: int = 120) -> str:
    """压缩为单行文本并按长度截断，供任务卡摘要使用。"""
    text = re.sub(r"\s+", " ", str(value or "")).strip()
    return text if len(text) <= limit else text[: limit - 1].rstrip() + "…"


def _handback_reason(metrics: dict[str, Any]) -> str:
    """从 stage_metrics 中提取早停回交主审的原因。"""
    replan = metrics.get("replan")
    checkpoint = metrics.get("checkpoint")
    if isinstance(replan, dict) and replan.get("needed"):
        return str(replan.get("reason") or "").strip()
    if isinstance(checkpoint, dict) and checkpoint.get("stopped"):
        return str(checkpoint.get("stop_note") or "").strip()
    return ""


def _build_card(row: Any, seq_no: int) -> dict[str, Any]:
    """把一行 subagent_runs 记录转换为看板任务卡（children 由外层补齐）。"""
    status = str(row["status"] or "").strip()
    metrics = _json_obj(row["stage_metrics_json"])
    replan = metrics.get("replan")
    checkpoint = metrics.get("checkpoint")
    replan_needed = bool(
        (isinstance(replan, dict) and replan.get("needed"))
        or (isinstance(checkpoint, dict) and checkpoint.get("stopped"))
    )
    lane = "needs_review" if (status == "done" and replan_needed) else _LANE_BY_STATUS.get(status, "failed")

    # 复用子代理活动的单行进展提炼，保持与主界面提示一致
    try:
        _, activity_text = summarize_subagent_activity(
            status=status,
            routing_reason=str(row["routing_reason"] or ""),
            tool_count=int(row["tool_count"] or 0),
            last_tool=row["_act_last_tool_json"],
            thinking_len=int(row["_act_thinking_len"] or 0),
            thinking_tail=str(row["_act_thinking_tail"] or ""),
            content_len=int(row["_act_content_len"] or 0),
            content_head=str(row["_act_content_head"] or ""),
            content_tail=str(row["_act_content_tail"] or ""),
            changed_files=row["changed_files_json"],
            change_summary=str(row["change_summary"] or ""),
            stage_metrics=metrics,
        )
    except Exception:
        activity_text = ""

    reason = _handback_reason(metrics)
    if activity_text:
        progress_text = activity_text
    elif replan_needed:
        progress_text = f"已早停回交主审：{reason}" if reason else "已早停回交主审"
    elif lane == "failed":
        progress_text = _single_line(row["error_text"], 120) or "执行失败"
    elif lane == "running":
        progress_text = "正在执行"
    else:
        progress_text = _single_line(row["change_summary"], 120) or "已完成"

    changed_files = _json_list(row["changed_files_json"])
    return {
        "run_id": str(row["id"]),
        "seq_no": seq_no,
        "parent_run_id": str(row["parent_run_id"] or ""),
        "depth": int(row["depth"] or 1),
        "harness": str(row["harness"] or ""),
        "model": str(row["model"] or ""),
        "effort": str(row["effort"] or ""),
        "task_summary": _single_line(row["task"], 120),
        "status": status,
        "lane": lane,
        "progress_text": progress_text,
        "changed_files_count": int(row["changed_files_count"] or 0),
        "changed_files": changed_files[:10],
        "duration_ms": int(row["duration_ms"] or 0),
        "cost_usd": round(float(row["cost_usd"] or 0.0), 6),
        "replan_needed": replan_needed,
        "started_at": float(row["created_at"] or 0.0),
        "finished_at": float(row["finished_at"] or 0.0),
        "children": [],
    }


def build_subagent_board(db: Any, thread_id: str, limit: int = 80) -> dict[str, Any]:
    """只读聚合指定主会话的全部子代理运行记录，生成并行任务看板。

    - summary：总量、运行中、完成、失败、早停回交、变更文件数、总耗时与总成本；
    - lanes：running / needs_review / completed / failed 四条泳道；
    - 每张卡携带 children 树形嵌套，孙任务通过 parent_run_id 挂到父卡下面。
    """
    tid = str(thread_id or "").strip()
    if not tid:
        raise ValueError("thread_id 不能为空")
    total_limit = _as_int(limit, "limit")
    if total_limit <= 0:
        raise ValueError("limit 必须为正整数")
    total_limit = min(total_limit, MAX_BOARD_LIMIT)

    with db._lock, db._connect() as conn:
        rows = conn.execute(_BOARD_SQL, (tid, total_limit)).fetchall()

    # 查询按时间倒序取最近记录，再翻转为正序，保证 seq_no 与创建顺序一致
    ordered = list(reversed(rows))
    cards = [_build_card(row, index) for index, row in enumerate(ordered, start=1)]

    # 先建立父子树，再按各自状态进入泳道（卡片状态独立，不因父卡归并）
    by_id = {card["run_id"]: card for card in cards}
    children_map: dict[str, list[dict[str, Any]]] = {}
    roots: list[dict[str, Any]] = []
    for card in cards:
        parent_id = card["parent_run_id"]
        if parent_id and parent_id in by_id and parent_id != card["run_id"]:
            children_map.setdefault(parent_id, []).append(card)
        else:
            roots.append(card)

    def attach(card: dict[str, Any], visited: set[str]) -> None:
        """递归挂载子卡，维护访问集合避免脏数据形成环。"""
        for child in children_map.get(card["run_id"], []):
            if child["run_id"] in visited:
                continue
            visited.add(child["run_id"])
            card["children"].append(child)
            attach(child, visited)

    for root in roots:
        attach(root, {root["run_id"]})

    lanes: dict[str, list[dict[str, Any]]] = {name: [] for name in _LANE_ORDER}
    for card in cards:
        lanes[card["lane"]].append(card)

    summary = {
        "total": len(cards),
        "running": len(lanes["running"]),
        "done": sum(1 for card in cards if card["status"] == "done"),
        "failed": len(lanes["failed"]),
        "handed_back": sum(1 for card in cards if card["replan_needed"]),
        "total_changed_files": sum(card["changed_files_count"] for card in cards),
        "total_duration_ms": sum(card["duration_ms"] for card in cards),
        "total_cost_usd": round(sum(
            card["cost_usd"] for card in cards
            if str(card.get("status") or "").strip().lower() not in ("error", "failed")
        ), 6),
    }

    return {"ok": True, "thread_id": tid, "summary": summary, "lanes": lanes}
