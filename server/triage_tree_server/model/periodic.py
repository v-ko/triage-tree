"""Pure cadence and period-rollover helpers for periodic TaskItems."""

from __future__ import annotations

import calendar
import re
from datetime import date, timedelta
from typing import Any

_PERIOD_RE = re.compile(r"^(\d+)([dwmy])$", re.IGNORECASE)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def parse_period_spec(raw: str | None) -> tuple[int, str] | None:
    if not raw:
        return None
    m = _PERIOD_RE.match(raw.strip())
    if not m:
        return None
    count = int(m.group(1))
    unit = m.group(2).lower()
    if count <= 0:
        return None
    return (count, unit)


def normalize_period_spec(raw: str | None) -> str:
    parsed = parse_period_spec(raw)
    return f"{parsed[0]}{parsed[1]}" if parsed else ""


def parse_period_days(raw: str | None) -> list[int]:
    if not raw:
        return []
    days: set[int] = set()
    for part in str(raw).split(","):
        s = part.strip()
        if not s:
            continue
        try:
            n = int(s)
        except ValueError:
            continue
        if 1 <= n <= 7:
            days.add(n)
    return sorted(days)


def _parse_iso_date(raw: str | None) -> date | None:
    if not raw or not _ISO_DATE_RE.match(raw.strip()):
        return None
    try:
        return date.fromisoformat(raw.strip())
    except ValueError:
        return None


def _add_months(d: date, months: int) -> date:
    total = (d.year * 12 + (d.month - 1)) + months
    year = total // 12
    month = (total % 12) + 1
    day = min(d.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def add_period_date(period: str, anchor: date, multiplier: int = 1) -> date:
    parsed = parse_period_spec(period)
    if parsed is None:
        return anchor
    count, unit = parsed
    n = count * multiplier
    if unit == "d":
        return anchor + timedelta(days=n)
    if unit == "w":
        return anchor + timedelta(days=n * 7)
    if unit == "m":
        return _add_months(anchor, n)
    return _add_months(anchor, n * 12)


def upcoming_periodic_due_date(
    period: str | None,
    current_next_due: str | None,
    completed_on: str | None,
    period_days_raw: str | None = None,
    today: str | None = None,
) -> str:
    """Compute the start/due date of the next cycle after completing the current one.

    Advances strictly past ``max(current_next_due, completed_on)`` while preserving
    the cadence anchor (weekday set / week-stride for weekly specs, day-of-month
    for monthly/yearly specs) so late completions do not cause schedule drift.
    """
    parsed = parse_period_spec(period)
    today_date = _parse_iso_date(today) or date.today()
    cur_date = _parse_iso_date(current_next_due)
    done_date = _parse_iso_date(completed_on)

    anchor = cur_date or done_date or today_date
    threshold = max(d for d in (cur_date, done_date) if d is not None) if (cur_date or done_date) else today_date

    if parsed is None:
        return (threshold + timedelta(days=1)).isoformat()

    count, unit = parsed
    if unit == "w":
        days = parse_period_days(period_days_raw)
        if days:
            # Step week-buckets of size `count` from the anchor's Monday so multi-week
            # parity (e.g. every 2 weeks) stays pinned to the anchor's schedule.
            anchor_monday = anchor - timedelta(days=anchor.isoweekday() - 1)
            threshold_monday = threshold - timedelta(days=threshold.isoweekday() - 1)
            weeks_diff = (threshold_monday - anchor_monday).days // 7
            bucket = max(0, weeks_diff // count)
            while True:
                bucket_monday = anchor_monday + timedelta(days=bucket * count * 7)
                for wd in days:
                    cand = bucket_monday + timedelta(days=wd - 1)
                    if cand > threshold:
                        return cand.isoformat()
                bucket += 1

    # Daily, monthly, yearly, or weekly without explicit weekday filter:
    # advance whole-period multiples from `anchor` until strictly after `threshold`.
    spec = f"{count}{unit}"
    k = 1
    while True:
        cand = add_period_date(spec, anchor, k)
        if cand > threshold:
            return cand.isoformat()
        k += 1


def previous_periodic_due_date(
    period: str | None,
    current_due: str,
    period_days_raw: str | None = None,
) -> str:
    """Return the cadence occurrence immediately preceding `current_due`."""
    parsed = parse_period_spec(period)
    cur_date = _parse_iso_date(current_due)
    if parsed is None or cur_date is None:
        return (cur_date - timedelta(days=1)).isoformat() if cur_date else current_due
    count, unit = parsed
    if unit == "w":
        days = parse_period_days(period_days_raw)
        if days:
            wd = cur_date.isoweekday()
            earlier = [d for d in days if d < wd]
            if earlier:
                return (cur_date - timedelta(days=wd - earlier[-1])).isoformat()
            cur_monday = cur_date - timedelta(days=wd - 1)
            prev_monday = cur_monday - timedelta(days=count * 7)
            return (prev_monday + timedelta(days=days[-1] - 1)).isoformat()
    return add_period_date(f"{count}{unit}", cur_date, -1).isoformat()


def compute_periodic_spawns(
    *,
    is_periodic: bool,
    period: str | None,
    period_days: str | None,
    next_due: str | None,
    frozen: bool = False,
    done: bool = False,
    archived_at: str | None = None,
    today: str | None = None,
    max_spawns: int = 60,
) -> tuple[list[tuple[str, str]], str] | None:
    """Return ``([(occurrence_iso, since_iso), ...], new_next_due)`` for due occurrences, or None."""
    if not is_periodic or archived_at or done or frozen:
        return None
    norm = normalize_period_spec(period)
    if not norm:
        return None

    today_date = _parse_iso_date(today) or date.today()
    cur_date = _parse_iso_date(next_due) or today_date
    if cur_date > today_date:
        return None

    spawns: list[tuple[str, str]] = []
    today_iso = today_date.isoformat()
    while cur_date <= today_date and len(spawns) < max_spawns:
        occ_iso = cur_date.isoformat()
        since_iso = previous_periodic_due_date(norm, occ_iso, period_days)
        spawns.append((occ_iso, since_iso))
        next_iso = upcoming_periodic_due_date(
            norm,
            occ_iso,
            occ_iso,
            period_days,
            today=today_iso,
        )
        next_date = date.fromisoformat(next_iso)
        if next_date <= cur_date:
            break
        cur_date = next_date

    if not spawns:
        return None
    return (spawns, cur_date.isoformat())
