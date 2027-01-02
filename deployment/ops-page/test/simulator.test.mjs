// Simulator controls (10.15): the pure helpers in www/simulator.js -- state chip, speed input, schedule checks,
// window across midnight, "Next: pauses at 23:00 IST".
// Run: node --test deployment/ops-page/test/simulator.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SIM_ACTIONS,
  presetName,
  formatRate,
  simState,
  parseRate,
  minutesOf,
  scheduleError,
  inWindow,
  localMinute,
  tzLabel,
  nextChange,
  nextText,
} from "../www/simulator.js";

// 2027-01-02 00:00 UTC = 05:30 IST
const MIDNIGHT_UTC = Date.UTC(2027, 0, 2, 0, 0);
const istMs = (h, m) => MIDNIGHT_UTC + (((h * 60 + m - 330) % 1440) + 1440) % 1440 * 60000;
const DAY = { enabled: true, start: "09:00", end: "23:00" };

test("action specs: the four simulator actions, none asks for a confirm", () => {
  assert.deepEqual(Object.keys(SIM_ACTIONS), ["sim-on", "sim-off", "sim-rate", "sim-schedule"]);
  for (const spec of Object.values(SIM_ACTIONS)) {
    assert.ok(spec.label && spec.icon && typeof spec.explain === "function");
    assert.equal(spec.confirm, undefined);
  }
});

test("state chip", () => {
  assert.deepEqual(simState({ paused: false, reporting: true }), { level: "ok", text: "Running" });
  assert.deepEqual(simState({ paused: true, reporting: true }), { level: "warn", text: "Paused" });
  assert.deepEqual(simState({ paused: true, reporting: false }), { level: "warn", text: "Paused" });
  assert.deepEqual(simState({ paused: false, reporting: false }), { level: "bad", text: "Not reporting" });
  assert.deepEqual(simState({ paused: null, error: "x" }), { level: "bad", text: "Unknown" });
  assert.deepEqual(simState(null), { level: "bad", text: "Unknown" });
});

test("preset names and the speed text", () => {
  assert.equal(presetName(0.05), "slow");
  assert.equal(presetName(0.12), "half");
  assert.equal(presetName(0.25), "normal");
  assert.equal(presetName(0.3), null);
  assert.equal(formatRate(0.12), "0.12 (half)");
  assert.equal(formatRate(0.5), "0.5");
  assert.equal(formatRate(null), "--");
});

test("custom speed: numbers in range only, rounded to 2 decimals", () => {
  assert.deepEqual(parseRate("0.12", 0.05, 1), { value: 0.12 });
  assert.deepEqual(parseRate(" .125 ", 0.05, 1), { value: 0.13 });
  assert.deepEqual(parseRate("1", 0.05, 1), { value: 1 });
  for (const bad of ["", "abc", "-0.1", "1e-1", "0.12x", null, undefined]) assert.ok(parseRate(bad, 0.05, 1).error, String(bad));
  assert.match(parseRate("0.01", 0.05, 1).error, /between 0.05 and 1/);
  assert.match(parseRate("2", 0.05, 1).error, /between/);
});

test("times and schedule checks", () => {
  assert.equal(minutesOf("00:00"), 0);
  assert.equal(minutesOf("23:59"), 1439);
  for (const bad of ["24:00", "9:00", "12:60", "", null, "12:00:00"]) assert.equal(minutesOf(bad), null, String(bad));
  assert.equal(scheduleError("09:00", "23:00"), null);
  assert.equal(scheduleError("22:00", "06:00"), null);
  assert.match(scheduleError("09:00", "09:00"), /different/);
  assert.match(scheduleError("", "23:00"), /HH:MM/);
});

test("window, also across midnight (end is outside)", () => {
  assert.equal(inWindow(9 * 60, "09:00", "23:00"), true);
  assert.equal(inWindow(23 * 60, "09:00", "23:00"), false);
  assert.equal(inWindow(2 * 60, "22:00", "06:00"), true);
  assert.equal(inWindow(12 * 60, "22:00", "06:00"), false);
  assert.equal(inWindow(6 * 60, "22:00", "06:00"), false);
});

test("local minute: IST fixed +05:30, other zones through Intl, unknown zone falls back to +05:30", () => {
  assert.equal(localMinute(MIDNIGHT_UTC, "Asia/Kolkata"), 330);
  assert.equal(localMinute(Date.UTC(2027, 0, 2, 20, 0), "Asia/Kolkata"), 90); // 01:30 the next day
  assert.equal(localMinute(MIDNIGHT_UTC, "UTC"), 0);
  assert.equal(localMinute(MIDNIGHT_UTC, "No/Such_Zone"), 330);
  assert.equal(tzLabel("Asia/Kolkata"), "IST");
  assert.equal(tzLabel("UTC"), "UTC");
});

test("next change inside and outside the window", () => {
  assert.deepEqual(nextChange(DAY, istMs(19, 40), "Asia/Kolkata"), { kind: "pauses", at: "23:00", inMin: 200 });
  assert.deepEqual(nextChange(DAY, istMs(23, 0), "Asia/Kolkata"), { kind: "starts", at: "09:00", inMin: 600 });
  assert.deepEqual(nextChange(DAY, istMs(8, 59), "Asia/Kolkata"), { kind: "starts", at: "09:00", inMin: 1 });
  const night = { enabled: true, start: "22:00", end: "06:00" };
  assert.deepEqual(nextChange(night, istMs(23, 30), "Asia/Kolkata"), { kind: "pauses", at: "06:00", inMin: 390 });
  assert.deepEqual(nextChange(night, istMs(12, 0), "Asia/Kolkata"), { kind: "starts", at: "22:00", inMin: 600 });
  assert.equal(nextChange({ ...DAY, enabled: false }, istMs(12, 0), "Asia/Kolkata"), null);
  assert.equal(nextChange(null, istMs(12, 0), "Asia/Kolkata"), null);
});

test("next change text", () => {
  assert.equal(nextText(DAY, istMs(19, 40), "Asia/Kolkata"), "Next: pauses at 23:00 IST (in 3 h 20 min)");
  assert.equal(nextText(DAY, istMs(21, 0), "Asia/Kolkata"), "Next: pauses at 23:00 IST (in 2 h)");
  assert.equal(nextText(DAY, istMs(8, 15), "Asia/Kolkata"), "Next: starts at 09:00 IST (in 45 min)");
  assert.equal(nextText({ ...DAY, enabled: false }, istMs(8, 15), "Asia/Kolkata"), "Schedule off: nothing is switched on or off by time.");
  assert.equal(nextText(null, 0, "Asia/Kolkata"), "");
});
