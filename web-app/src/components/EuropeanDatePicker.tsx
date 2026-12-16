import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  buildEuroMonthGrid,
  EURO_MONTH_FULL,
  EURO_WEEKDAY_TWO_MON,
  formatEuroDate,
  parseEuroDateInput,
  parseIsoDateParts,
} from "../model/dateFormat";
import { todayIso } from "../model/taskLogic";

export interface EuropeanDatePickerProps {
  /** Canonical ISO `YYYY-MM-DD`, or `""` when unset. */
  value: string;
  /** Emits canonical ISO `YYYY-MM-DD`, or `""` when cleared. */
  onChange: (isoDate: string) => void;
  /** Whether clearing/empty input is permitted (default true). */
  allowClear?: boolean;
  /** CSS class on the root picker control (defaults to `"detail-freeze-date"`). */
  className?: string;
  title?: string;
  ariaLabel?: string;
  placeholder?: string;
}

const POPOVER_W = 244;
const POPOVER_H = 278;

function resolveInitialView(value: string): { year: number; month: number } {
  const parts = parseIsoDateParts(value) ?? parseIsoDateParts(todayIso());
  if (parts) return { year: parts.year, month: parts.month - 1 };
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() };
}

export const EuropeanDatePicker: React.FC<EuropeanDatePickerProps> = ({
  value,
  onChange,
  allowClear = true,
  className = "detail-freeze-date",
  title = "Choose date (DD.MM.YYYY)",
  ariaLabel,
  placeholder = "dd.mm.yyyy",
}) => {
  const [text, setText] = useState(() => formatEuroDate(value));
  const [invalid, setInvalid] = useState(false);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState(() => resolveInitialView(value));
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const isFocusedRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;

  useEffect(() => {
    if (isFocusedRef.current) {
      const trimmed = textRef.current.trim();
      const parsed = trimmed ? parseEuroDateInput(trimmed) : "";
      if (parsed === value) return;
    }
    setText(formatEuroDate(value));
    setInvalid(false);
  }, [value]);

  const updatePos = useCallback(() => {
    const el = rootRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const pad = 8;
    const spaceBelow = window.innerHeight - rect.bottom - pad;
    const openAbove = spaceBelow < POPOVER_H && rect.top > POPOVER_H + pad;
    const top = openAbove
      ? Math.max(pad, rect.top - POPOVER_H - 4)
      : Math.min(window.innerHeight - POPOVER_H - pad, rect.bottom + 4);
    const preferredLeft = rect.right - POPOVER_W;
    const left = Math.max(
      pad,
      Math.min(window.innerWidth - POPOVER_W - pad, preferredLeft)
    );
    setPos({ top, left });
  }, []);

  const openCalendar = useCallback(() => {
    const parsed = parseEuroDateInput(text);
    setView(resolveInitialView(parsed ?? value));
    setOpen(true);
  }, [text, value]);

  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    updatePos();
  }, [open, updatePos]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setText(formatEuroDate(value));
        setInvalid(false);
      }
    };
    const onReposition = () => updatePos();

    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePos, value]);

  const commitText = (raw: string, closeAfter: boolean) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      if (allowClear) {
        setText("");
        setInvalid(false);
        if (value !== "") onChange("");
        if (closeAfter) setOpen(false);
      } else {
        setText(formatEuroDate(value));
        setInvalid(false);
        if (closeAfter) setOpen(false);
      }
      return;
    }
    const iso = parseEuroDateInput(trimmed);
    if (iso) {
      setText(formatEuroDate(iso));
      setInvalid(false);
      if (iso !== value) onChange(iso);
      if (closeAfter) setOpen(false);
    } else {
      setText(formatEuroDate(value));
      setInvalid(false);
    }
  };

  const selectDay = (iso: string) => {
    setText(formatEuroDate(iso));
    setInvalid(false);
    setOpen(false);
    if (iso !== value) onChange(iso);
  };

  const shiftMonth = (delta: number) => {
    setView((cur) => {
      const next = new Date(Date.UTC(cur.year, cur.month + delta, 1));
      return { year: next.getUTCFullYear(), month: next.getUTCMonth() };
    });
  };

  const today = todayIso();
  const days = open ? buildEuroMonthGrid(view.year, view.month) : [];

  return (
    <div
      ref={rootRef}
      className={`euro-date-picker ${className}${open ? " is-open" : ""}${invalid ? " is-invalid" : ""}`}
      title={title}
    >
      <input
        ref={inputRef}
        type="text"
        className="euro-date-input"
        inputMode="numeric"
        autoComplete="off"
        spellCheck={false}
        placeholder={placeholder}
        aria-label={ariaLabel ?? title}
        value={text}
        onFocus={() => {
          isFocusedRef.current = true;
        }}
        onClick={() => {
          if (!open) openCalendar();
        }}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          const trimmed = next.trim();
          if (!trimmed) {
            setInvalid(!allowClear);
            if (allowClear && value !== "") onChange("");
            return;
          }
          const parsed = parseEuroDateInput(trimmed);
          setInvalid(!parsed);
          if (parsed) {
            const p = parseIsoDateParts(parsed);
            if (p) setView({ year: p.year, month: p.month - 1 });
            if (parsed !== value) onChange(parsed);
          }
        }}
        onBlur={() => {
          isFocusedRef.current = false;
          commitText(text, false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            commitText(text, true);
          } else if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            openCalendar();
          } else if (e.key === "Escape" && !open) {
            e.stopPropagation();
            setText(formatEuroDate(value));
            setInvalid(false);
            inputRef.current?.blur();
          }
        }}
      />
      <button
        type="button"
        className="euro-date-trigger"
        aria-label="Open calendar"
        aria-haspopup="dialog"
        aria-expanded={open}
        tabIndex={-1}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          if (open) setOpen(false);
          else {
            inputRef.current?.focus();
            openCalendar();
          }
        }}
      >
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="2" y="3" width="12" height="11" rx="1.6" />
          <path d="M5 1.8v2.4M11 1.8v2.4M2 6.5h12" strokeLinecap="round" />
        </svg>
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={popoverRef}
            className="euro-cal-popover"
            role="dialog"
            aria-label="Choose date"
            style={{ top: `${pos.top}px`, left: `${pos.left}px` }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="euro-cal-header">
              <button
                type="button"
                className="euro-cal-nav"
                title="Previous year"
                aria-label="Previous year"
                onClick={() => shiftMonth(-12)}
              >
                «
              </button>
              <button
                type="button"
                className="euro-cal-nav"
                title="Previous month"
                aria-label="Previous month"
                onClick={() => shiftMonth(-1)}
              >
                ‹
              </button>
              <span className="euro-cal-title">
                {EURO_MONTH_FULL[view.month]} {view.year}
              </span>
              <button
                type="button"
                className="euro-cal-nav"
                title="Next month"
                aria-label="Next month"
                onClick={() => shiftMonth(1)}
              >
                ›
              </button>
              <button
                type="button"
                className="euro-cal-nav"
                title="Next year"
                aria-label="Next year"
                onClick={() => shiftMonth(12)}
              >
                »
              </button>
            </div>

            <div className="euro-cal-weekdays" role="row">
              {EURO_WEEKDAY_TWO_MON.map((wd, idx) => (
                <span
                  key={wd}
                  className={`euro-cal-wd${idx >= 5 ? " is-weekend" : ""}`}
                  role="columnheader"
                >
                  {wd}
                </span>
              ))}
            </div>

            <div className="euro-cal-grid" role="grid">
              {days.map((cell) => {
                const isSelected = Boolean(value) && cell.iso === value;
                const isToday = cell.iso === today;
                return (
                  <button
                    key={cell.iso}
                    type="button"
                    data-iso={cell.iso}
                    className={[
                      "euro-cal-day",
                      !cell.inMonth ? "is-outside" : "",
                      cell.isWeekend ? "is-weekend" : "",
                      isToday ? "is-today" : "",
                      isSelected ? "is-selected" : "",
                    ]
                      .filter(Boolean)
                      .join(" ")}
                    aria-pressed={isSelected}
                    aria-current={isToday ? "date" : undefined}
                    onClick={() => selectDay(cell.iso)}
                  >
                    {cell.day}
                  </button>
                );
              })}
            </div>

            <div className="euro-cal-footer">
              <button
                type="button"
                className="euro-cal-action"
                onClick={() => selectDay(today)}
              >
                Today
              </button>
              {allowClear && value && (
                <button
                  type="button"
                  className="euro-cal-action muted"
                  onClick={() => {
                    setText("");
                    setInvalid(false);
                    setOpen(false);
                    onChange("");
                  }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
