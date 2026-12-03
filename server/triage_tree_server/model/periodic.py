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


def compute_period_rollover(
    *,
    status: str,
    period: str | None,
    period_days: str | None,
    next_due: str | None,
    last_done: str | None,
    period_history: list[dict[str, Any]] | None,
    archived_at: str | None = None,
    today: str | None = None,
) -> dict[str, Any] | None:
    """Return field updates to roll a completed periodic item into its next cycle, or None."""
    if archived_at:
        return None
    if status != "done":
        return None
    norm = normalize_period_spec(period)
    if not norm:
        return None

    today_iso = (_parse_iso_date(today) or date.today()).isoformat()
    completed_at = (_parse_iso_date(last_done) or _parse_iso_date(next_due) or date.fromisoformat(today_iso)).isoformat()
    due_of_finished = (_parse_iso_date(next_due) or date.fromisoformat(completed_at)).isoformat()
    upcoming = upcoming_periodic_due_date(
        norm,
        due_of_finished,
        completed_at,
        period_days,
        today=today_iso,
    )
    if today_iso < upcoming:
        return None

    history: list[dict[str, Any]] = [
        dict(entry) for entry in (period_history or []) if isinstance(entry, dict)
    ]
    entry = {"due": due_of_finished, "completed_at": completed_at}
    if history and history[-1].get("due") == due_of_finished:
        history[-1] = entry
    else:
        history.append(entry)

    return {
        "status": "ready",
        "next_due": upcoming,
        "last_done": completed_at,
        "period_history": history,
    }
