"""Pure schedule math for Periodic template hosts (stateless, derived from cadence + anchor + today)."""

from __future__ import annotations

import calendar
import re
from dataclasses import dataclass
from datetime import date, timedelta

_PERIOD_RE = re.compile(r"^(\d+)\s*([dwmy])$", re.IGNORECASE)
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@dataclass(frozen=True)
class PeriodicScheduleDates:
    """Derived cycle dates around `today` for a Periodic host."""

    current: str  # Latest scheduled occurrence <= today
    next: str  # Earliest scheduled occurrence > today
    following: str  # Earliest scheduled occurrence > next (leeway end for `next`)
    current_since: str  # Occurrence immediately before `current`
    next_since: str  # Occurrence immediately before `next` (== current)


def parse_period_spec(raw: str | None) -> tuple[int, str] | None:
    if not raw:
        return None
    m = _PERIOD_RE.match(raw.strip())
    if not m:
        return None
    count = int(m.group(1))
    unit = m.group(2).lower()
    if count <= 0 or count > 999:
        return None
    return (count, unit)


def normalize_period_spec(raw: str | None) -> str:
    parsed = parse_period_spec(raw)
    return f"{parsed[0]}{parsed[1]}" if parsed else ""


def normalize_leeway_spec(raw: str | None, *, allow_cycle: bool = False) -> str | None:
    """Normalize a relative periodic leeway spec (`none`, `0d`, `<N><d|w|m|y>`, or optionally `cycle`)."""
    if not raw:
        return None
    clean = str(raw).strip().lower()
    if not clean:
        return None
    if clean == "none":
        return "none"
    if clean == "cycle":
        return "cycle" if allow_cycle else None
    if clean in ("0", "0d"):
        return "0d"
    parsed = parse_period_spec(clean)
    if parsed and parsed[0] <= 999:
        return f"{parsed[0]}{parsed[1]}"
    return None


def resolve_periodic_leeway(
    occ_iso: str,
    next_occ_iso: str,
    leeway_spec: str | None = None,
) -> tuple[str | None, str | None]:
    """Resolve `(leeway_until, leeway_since)` for a periodic occurrence starting on `occ_iso`."""
    norm = normalize_leeway_spec(leeway_spec, allow_cycle=True)
    if norm == "none":
        return (None, None)
    if norm == "0d":
        return (occ_iso, occ_iso)
    if norm and norm != "cycle":
        occ_date = _parse_iso_date(occ_iso)
        if occ_date is not None:
            return (add_period_date(norm, occ_date, 1).isoformat(), occ_iso)
    return (next_occ_iso, occ_iso)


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
    if not raw:
        return None
    clean = raw.strip()[:10]
    if not _ISO_DATE_RE.match(clean):
        return None
    try:
        return date.fromisoformat(clean)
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


def compute_periodic_schedule(
    period: str | None,
    period_days_raw: str | None = None,
    anchor: str | None = None,
    today: str | None = None,
) -> PeriodicScheduleDates | None:
    """Purely compute `(current <= today, next > today)` for a periodic schedule."""
    parsed = parse_period_spec(period)
    if parsed is None:
        return None
    today_date = _parse_iso_date(today) or date.today()
    anchor_date = _parse_iso_date(anchor) or today_date
    count, unit = parsed

    if unit == "d":
        diff_days = (today_date - anchor_date).days
        k = diff_days // count
        cur_date = anchor_date + timedelta(days=k * count)
        nxt_date = anchor_date + timedelta(days=(k + 1) * count)
        fol_date = anchor_date + timedelta(days=(k + 2) * count)
    elif unit == "w":
        days = parse_period_days(period_days_raw) or [anchor_date.isoweekday()]
        anchor_monday = anchor_date - timedelta(days=anchor_date.isoweekday() - 1)
        today_monday = today_date - timedelta(days=today_date.isoweekday() - 1)
        weeks_diff = (today_monday - anchor_monday).days // 7
        b0 = weeks_diff // count
        cands: list[date] = []
        for b in (b0 - 1, b0, b0 + 1, b0 + 2):
            bucket_monday = anchor_monday + timedelta(days=b * count * 7)
            for wd in days:
                cands.append(bucket_monday + timedelta(days=wd - 1))
        cands.sort()
        cur_date = max(d for d in cands if d <= today_date)
        future = [d for d in cands if d > today_date]
        nxt_date = future[0]
        fol_date = future[1]
    else:
        step = count if unit == "m" else count * 12
        months_diff = (today_date.year - anchor_date.year) * 12 + (
            today_date.month - anchor_date.month
        )
        k0 = months_diff // step
        cands = [_add_months(anchor_date, k * step) for k in (k0 - 1, k0, k0 + 1, k0 + 2, k0 + 3)]
        cands.sort()
        cur_date = max(d for d in cands if d <= today_date)
        future = [d for d in cands if d > today_date]
        nxt_date = future[0]
        fol_date = future[1]

    cur_iso = cur_date.isoformat()
    nxt_iso = nxt_date.isoformat()
    fol_iso = fol_date.isoformat()
    cur_since = previous_periodic_due_date(f"{count}{unit}", cur_iso, period_days_raw)
    return PeriodicScheduleDates(
        current=cur_iso,
        next=nxt_iso,
        following=fol_iso,
        current_since=cur_since,
        next_since=cur_iso,
    )


def compute_periodic_current_due(
    *,
    is_periodic: bool,
    period: str | None,
    period_days: str | None,
    period_anchor: str | None,
    created_at: str | None = None,
    frozen: bool = False,
    done: bool = False,
    archived_at: str | None = None,
    today: str | None = None,
) -> tuple[str, str] | None:
    """Return `(current_occ_iso, leeway_until_iso)` eligible for auto-spawn on `today`, or `None`.

    The spawned occurrence begins on `current_occ_iso` and has leeway until the next
    occurrence (`leeway_until_iso = sched.next`). Only returns a due occurrence when
    `current_occ >= anchor_date` so future anchors (or occurrences from before a newly
    created host existed) are not auto-spawned.
    """
    if not is_periodic or archived_at or done or frozen:
        return None
    norm = normalize_period_spec(period)
    if not norm:
        return None
    today_date = _parse_iso_date(today) or date.today()
    anchor_date = _parse_iso_date(period_anchor) or _parse_iso_date(created_at) or today_date
    sched = compute_periodic_schedule(
        norm,
        period_days,
        anchor=anchor_date.isoformat(),
        today=today_date.isoformat(),
    )
    if sched is None:
        return None
    if sched.current < anchor_date.isoformat():
        return None
    return (sched.current, sched.next)
