import assert from "node:assert/strict";
import test from "node:test";
import {
  buildEuroMonthGrid,
  formatEuroDate,
  formatEuroDateTime,
  formatEuroShortDate,
  formatEuroSnooze,
  formatEuroWeekdayDate,
  parseEuroDateInput,
} from "../src/model/dateFormat.ts";
import {
  computePeriodPhase,
  formatPeriodSummary,
  formatShortHumanDate,
} from "../src/model/taskLogic.ts";
import { computeReferencePeriodDays } from "../src/model/priorityScore.ts";

test("formats calendar dates, timestamps, short human dates, snoozes, and domain summaries in European order", () => {
  const refNow = new Date(2026, 11, 16, 10, 0, 0); // 16 Dec 2026 10:00 local

  // Canonical YYYY-MM-DD -> DD.MM.YYYY without timezone shift
  assert.equal(formatEuroDate("2026-01-05"), "05.01.2026");
  assert.equal(formatEuroDate("2026-12-31"), "31.12.2026");
  assert.equal(formatEuroDate(""), "");

  // Local timestamp -> DD.MM.YYYY HH:mm (24h)
  const localTs = new Date(2026, 11, 16, 14, 5, 0).toISOString();
  assert.equal(formatEuroDateTime(localTs), "16.12.2026 14:05");
  assert.equal(formatEuroDateTime("2026-12-16"), "16.12.2026");

  // Short human dates: day before month, no US comma
  assert.equal(formatEuroShortDate("2026-12-16", refNow), "16 Dec");
  assert.equal(formatEuroShortDate("2025-04-03", refNow), "3 Apr 2025");

  // Weekday human dates & cross-year scrub pill format
  assert.equal(formatShortHumanDate("2026-12-16"), "Wed, 16 Dec");
  assert.equal(
    formatEuroWeekdayDate("2026-12-16", { includeYearIfDifferent: true, nowYear: 2026 }),
    "Wed, 16 Dec"
  );
  assert.equal(
    formatEuroWeekdayDate("2027-01-09", { includeYearIfDifferent: true, nowYear: 2026 }),
    "9 Jan 2027"
  );

  // Yearly periodic summary uses European day-before-month
  assert.equal(formatPeriodSummary("1y", "2026-12-16"), "Annually on 16 Dec");

  // Snooze formatting: Today / Tomorrow / day-first 24h / indefinite omitted
  assert.equal(
    formatEuroSnooze(new Date(2026, 11, 16, 18, 30).toISOString(), refNow),
    "Today 18:30"
  );
  assert.equal(
    formatEuroSnooze(new Date(2026, 11, 17, 9, 5).toISOString(), refNow),
    "Tomorrow 09:05"
  );
  assert.equal(
    formatEuroSnooze(new Date(2026, 11, 24, 15, 0).toISOString(), refNow),
    "24 Dec 15:00"
  );
  assert.equal(
    formatEuroSnooze(new Date(2027, 0, 5, 8, 15).toISOString(), refNow),
    "5 Jan 2027 08:15"
  );
  assert.equal(
    formatEuroSnooze(new Date(2036, 11, 16, 10, 0).toISOString(), refNow),
    ""
  );

  // Domain tooltips format dates as DD.MM.YYYY instead of raw ISO
  const phase = computePeriodPhase(
    {
      status: "ready",
      frozen: false,
      leewayUntil: "2026-12-25",
      leewaySince: "2026-12-16",
      period: null,
      periodDays: null,
      periodAnchor: null,
    },
    "2w",
    "2026-12-16T09:00:00Z",
    "2026-12-16"
  );
  assert.ok(phase?.tooltip.includes("25.12.2026"), `expected DD.MM.YYYY in: ${phase?.tooltip}`);

  const refPeriod = computeReferencePeriodDays({
    isPeriodic: false,
    startDate: "2026-12-25",
    leewaySince: "2026-12-16",
  });
  assert.ok(
    refPeriod.source.includes("16.12.2026 → 25.12.2026"),
    `expected European span in: ${refPeriod.source}`
  );
});

test("parses European date inputs strictly and rejects impossible calendar dates", () => {
  // Primary DD.MM.YYYY + single-digit day/month + slash/dash + ISO paste fallback
  assert.equal(parseEuroDateInput("16.12.2026"), "2026-12-16");
  assert.equal(parseEuroDateInput("5.1.2026"), "2026-01-05");
  assert.equal(parseEuroDateInput("05/03/2026"), "2026-03-05");
  assert.equal(parseEuroDateInput("05-03-2026"), "2026-03-05");
  assert.equal(parseEuroDateInput("2026-03-05"), "2026-03-05");

  // Leap year validation
  assert.equal(parseEuroDateInput("29.02.2024"), "2024-02-29");
  assert.equal(parseEuroDateInput("29.02.2025"), null);

  // Rejects US month-first dates with month > 12 and impossible calendar days
  assert.equal(parseEuroDateInput("12.31.2026"), null);
  assert.equal(parseEuroDateInput("31.04.2026"), null);
  assert.equal(parseEuroDateInput("00.05.2026"), null);
  assert.equal(parseEuroDateInput("not-a-date"), null);
});

test("builds Monday-first 6-week European calendar grids", () => {
  // November 2026 starts on Sunday -> Mon 26 Oct is index 0, Sun 1 Nov is index 6 (weekend)
  const nov2026 = buildEuroMonthGrid(2026, 10);
  assert.equal(nov2026.length, 42);
  assert.deepEqual(nov2026[0], {
    iso: "2026-10-26",
    day: 26,
    inMonth: false,
    isWeekend: false,
  });
  assert.deepEqual(nov2026[6], {
    iso: "2026-11-01",
    day: 1,
    inMonth: true,
    isWeekend: true,
  });
  // Saturday & Sunday occupy columns 5 and 6 on every row
  for (let i = 0; i < 42; i++) {
    assert.equal(nov2026[i].isWeekend, i % 7 >= 5);
  }

  // June 2026 starts on Monday -> 1 Jun is index 0
  const jun2026 = buildEuroMonthGrid(2026, 5);
  assert.equal(jun2026[0].iso, "2026-06-01");
  assert.equal(jun2026[0].inMonth, true);
  assert.equal(jun2026[0].isWeekend, false);
});
