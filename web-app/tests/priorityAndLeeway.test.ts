import assert from "node:assert/strict";
import test from "node:test";
import {
  computePriorityScore,
  computeReferencePeriodDays,
  parsePriorityFormula,
} from "../src/model/priorityScore.ts";
import { normalizeLeewaySpec, resolvePeriodicLeeway } from "../src/model/taskLogic.ts";

test("passthrough priority formulas i (Importance) and l (Leeway) work directly while blended formulas stay intact", () => {
  assert.equal(parsePriorityFormula("i"), "i");
  assert.equal(parsePriorityFormula("l"), "l");

  // Importance passthrough ignores leeway completely
  const impWithLeeway = computePriorityScore("i", {
    importance: 6.4,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(impWithLeeway.score, 6.4);
  assert.equal(impWithLeeway.repr, "i(0d, 6.4)=6.4");

  // Leeway passthrough scores purely from τ and returns 0 when leeway is unset
  const leewayMid = computePriorityScore("l", {
    importance: 9.5,
    daysToStart: 7,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(leewayMid.score, 5.0);

  const leewayDue = computePriorityScore("l", {
    importance: 0,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.equal(leewayDue.score, 10.0);

  const leewayUnscheduled = computePriorityScore("l", {
    importance: 9.5,
    daysToStart: null,
    periodDays: null,
    periodSource: "unscheduled",
  });
  assert.equal(leewayUnscheduled.score, 0.0);

  // Existing blended formula z remains unchanged when I = 0
  const blendedZeroImp = computePriorityScore("z", {
    importance: 0,
    daysToStart: 0,
    periodDays: 14,
    periodSource: "horizon 2w (14d)",
  });
  assert.ok(blendedZeroImp.score < 5.1);
});

test("periodic leeway specs resolve cleanly and spawned periodic items use their leeway span for P", () => {
  assert.equal(normalizeLeewaySpec("3D"), "3d");
  assert.equal(normalizeLeewaySpec("0"), "0d");
  assert.equal(normalizeLeewaySpec("NONE"), "none");
  assert.equal(normalizeLeewaySpec("cycle", false), "");
  assert.equal(normalizeLeewaySpec("cycle", true), "cycle");

  assert.deepEqual(resolvePeriodicLeeway("2026-04-01", "2026-05-01", null), {
    leewayUntil: "2026-05-01",
    leewaySince: "2026-04-01",
  });
  assert.deepEqual(resolvePeriodicLeeway("2026-04-01", "2026-05-01", "3d"), {
    leewayUntil: "2026-04-04",
    leewaySince: "2026-04-01",
  });
  assert.deepEqual(resolvePeriodicLeeway("2026-04-01", "2026-05-01", "0d"), {
    leewayUntil: "2026-04-01",
    leewaySince: "2026-04-01",
  });
  assert.deepEqual(resolvePeriodicLeeway("2026-04-01", "2026-05-01", "none"), {
    leewayUntil: null,
    leewaySince: null,
  });

  // Monthly spawned periodic item with custom 3d leeway uses 3d as P, not 30d
  const customRef = computeReferencePeriodDays({
    isPeriodic: true,
    periodSpec: "1m",
    startDate: "2026-04-04",
    leewaySince: "2026-04-01",
    horizonDays: 14,
  });
  assert.equal(customRef.days, 3);

  // Same-day (0d) leeway uses P=1d
  const sameDayRef = computeReferencePeriodDays({
    isPeriodic: true,
    periodSpec: "1m",
    startDate: "2026-04-01",
    leewaySince: "2026-04-01",
    horizonDays: 14,
  });
  assert.equal(sameDayRef.days, 1);
});
