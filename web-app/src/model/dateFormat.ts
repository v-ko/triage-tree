/**
 * Locale-independent European date & time formatting, parsing, and Monday-first
 * calendar grid helpers.
 *
 * Storage and wire formats remain canonical ISO (`YYYY-MM-DD` / ISO-8601);
 * these helpers are purely for user-facing display and European input parsing.
 */

export const EURO_MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export const EURO_MONTH_FULL = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

export const EURO_WEEKDAY_SHORT_MON = [
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
  "Sun",
] as const;

export const EURO_WEEKDAY_TWO_MON = [
  "Mo",
  "Tu",
  "We",
  "Th",
  "Fr",
  "Sa",
  "Su",
] as const;

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EURO_INPUT_RE = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1000 ||
    year > 9999 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export interface IsoDateParts {
  year: number;
  month: number;
  day: number;
}

export function parseIsoDateParts(iso: string | null | undefined): IsoDateParts | null {
  const clean = (iso || "").trim();
  const m = ISO_DATE_RE.exec(clean);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return { year, month, day };
}

export function formatIsoDateParts(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Format an ISO date (`YYYY-MM-DD`) or ISO timestamp as European `DD.MM.YYYY`.
 * Pure calendar dates never shift across timezones.
 */
export function formatEuroDate(iso: string | null | undefined): string {
  const raw = (iso || "").trim();
  if (!raw) return "";
  const parts = parseIsoDateParts(raw);
  if (parts) {
    return `${pad2(parts.day)}.${pad2(parts.month)}.${parts.year}`;
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return `${pad2(dt.getDate())}.${pad2(dt.getMonth() + 1)}.${dt.getFullYear()}`;
}

/**
 * Format an ISO timestamp as European `DD.MM.YYYY HH:mm` (24-hour clock).
 * Date-only `YYYY-MM-DD` inputs format as `DD.MM.YYYY`.
 */
export function formatEuroDateTime(iso: string | null | undefined): string {
  const raw = (iso || "").trim();
  if (!raw) return "";
  const parts = parseIsoDateParts(raw);
  if (parts) {
    return `${pad2(parts.day)}.${pad2(parts.month)}.${parts.year}`;
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return `${pad2(dt.getDate())}.${pad2(dt.getMonth() + 1)}.${dt.getFullYear()} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`;
}

/**
 * Format an ISO date or timestamp in compact European human style:
 * `16 Dec` (same year) or `16 Dec 2025` (different year).
 */
export function formatEuroShortDate(
  iso: string | null | undefined,
  now: Date = new Date()
): string {
  const raw = (iso || "").trim();
  if (!raw) return "";
  const curYear = now.getFullYear();
  const parts = parseIsoDateParts(raw);
  if (parts) {
    const mon = EURO_MONTH_SHORT[parts.month - 1] ?? "";
    return parts.year === curYear
      ? `${parts.day} ${mon}`
      : `${parts.day} ${mon} ${parts.year}`;
  }
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return formatEuroDate(raw.slice(0, 10));
  const mon = EURO_MONTH_SHORT[dt.getMonth()] ?? "";
  return dt.getFullYear() === curYear
    ? `${dt.getDate()} ${mon}`
    : `${dt.getDate()} ${mon} ${dt.getFullYear()}`;
}

/**
 * Format a `YYYY-MM-DD` date with weekday in European day-first order:
 * `Wed, 16 Dec` (or `16 Dec 2027` when `includeYearIfDifferent` is set and year differs).
 */
export function formatEuroWeekdayDate(
  dateIso: string,
  opts?: { includeYearIfDifferent?: boolean; nowYear?: number }
): string {
  const parts = parseIsoDateParts(dateIso);
  if (!parts) return dateIso;
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  const mon = EURO_MONTH_SHORT[parts.month - 1] ?? "";
  if (opts?.includeYearIfDifferent) {
    const curYear = opts.nowYear ?? new Date().getFullYear();
    if (parts.year !== curYear) {
      return `${parts.day} ${mon} ${parts.year}`;
    }
  }
  const wdIdx = (d.getUTCDay() + 6) % 7; // Monday = 0 .. Sunday = 6
  const wd = EURO_WEEKDAY_SHORT_MON[wdIdx] ?? "";
  return `${wd}, ${parts.day} ${mon}`;
}

/**
 * Format a `YYYY-MM-DD` date's day & month in European order: `16 Dec`.
 */
export function formatEuroMonthDay(dateIso: string): string {
  const parts = parseIsoDateParts(dateIso);
  if (!parts) return dateIso;
  const mon = EURO_MONTH_SHORT[parts.month - 1] ?? "";
  return `${parts.day} ${mon}`;
}

/**
 * Format a snooze target timestamp using 24-hour clock and European day-first order:
 * `Today 14:30`, `Tomorrow 09:00`, `16 Dec 14:30`, or `16 Dec 2027 14:30`.
 */
export function formatEuroSnooze(
  iso: string | null | undefined,
  now: Date = new Date()
): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  // Indefinite-style snoozes (e.g. our 10y default) display simply as "Frozen"
  if (dt.getTime() - now.getTime() > 366 * 86_400_000) return "";
  const hh = pad2(dt.getHours());
  const mm = pad2(dt.getMinutes());
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) return `Today ${hh}:${mm}`;
  const tmrw = new Date(now);
  tmrw.setDate(tmrw.getDate() + 1);
  if (
    dt.getFullYear() === tmrw.getFullYear() &&
    dt.getMonth() === tmrw.getMonth() &&
    dt.getDate() === tmrw.getDate()
  ) {
    return `Tomorrow ${hh}:${mm}`;
  }
  const mon = EURO_MONTH_SHORT[dt.getMonth()] ?? "";
  return dt.getFullYear() === now.getFullYear()
    ? `${dt.getDate()} ${mon} ${hh}:${mm}`
    : `${dt.getDate()} ${mon} ${dt.getFullYear()} ${hh}:${mm}`;
}

/**
 * Parse user-entered European date text (`DD.MM.YYYY`, `DD/MM/YYYY`, `DD-MM-YYYY`)
 * or canonical ISO (`YYYY-MM-DD`) into canonical `YYYY-MM-DD`, rejecting invalid calendar dates.
 */
export function parseEuroDateInput(raw: string): string | null {
  const clean = raw.trim();
  if (!clean) return null;

  const isoParts = parseIsoDateParts(clean);
  if (isoParts) {
    return formatIsoDateParts(isoParts.year, isoParts.month, isoParts.day);
  }

  const m = EURO_INPUT_RE.exec(clean);
  if (!m) return null;
  const day = Number(m[1]);
  const month = Number(m[2]);
  const year = Number(m[3]);
  if (!isValidCalendarDate(year, month, day)) return null;
  return formatIsoDateParts(year, month, day);
}

export interface EuroCalendarDay {
  iso: string;
  day: number;
  inMonth: boolean;
  isWeekend: boolean;
}

/**
 * Build a 6-week (42-day) Monday-first calendar grid for `(year, monthIndex0)`.
 */
export function buildEuroMonthGrid(
  year: number,
  monthIndex0: number
): EuroCalendarDay[] {
  const firstOfMonth = new Date(Date.UTC(year, monthIndex0, 1));
  const firstMonOffset = (firstOfMonth.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  const startUtc = new Date(Date.UTC(year, monthIndex0, 1 - firstMonOffset));

  const cells: EuroCalendarDay[] = [];
  for (let i = 0; i < 42; i++) {
    const cur = new Date(startUtc.getTime() + i * 86_400_000);
    const y = cur.getUTCFullYear();
    const m = cur.getUTCMonth();
    const d = cur.getUTCDate();
    const col = i % 7;
    cells.push({
      iso: formatIsoDateParts(y, m + 1, d),
      day: d,
      inMonth: y === year && m === monthIndex0,
      isWeekend: col >= 5,
    });
  }
  return cells;
}
