// Mirvo simulator controls in the A1 card (10.15): state, On / Off, speed, day schedule.
// Reads status.simulator (collector, simulator.py); every change goes through the page's runAction, so the
// running state, the toasts and the history are the same as for the other buttons. textContent only.
// The pure helpers at the top are tested in test/simulator.test.mjs.

// Action specs merged into app.js ACTIONS. No confirm: each change is instantly reversible from here and only
// touches synthetic demo traffic.
export const SIM_ACTIONS = {
  "sim-on": { label: "Simulator on", icon: "refresh", explain: () => "Starts the Mirvo simulator (demo traffic)." },
  "sim-off": { label: "Simulator off", icon: "refresh", explain: () => "Pauses the Mirvo simulator (demo traffic)." },
  "sim-rate": { label: "Simulator speed", icon: "refresh", explain: () => "Sets how fast the Mirvo simulator runs." },
  "sim-schedule": { label: "Simulator schedule", icon: "clock", explain: () => "Saves the hours the Mirvo simulator runs." },
};

// Names for the usual speeds (config presets 0.05 / 0.12 / 0.25; 0.25 is the Mirvo default).
const PRESET_NAMES = { "0.05": "slow", "0.12": "half", "0.25": "normal" };
const HHMM = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const FIXED_OFFSETS = { "Asia/Kolkata": 330, "Asia/Calcutta": 330 };

// ---------- pure helpers ----------

export function presetName(rate) {
  return rate == null ? null : PRESET_NAMES[Number(rate).toFixed(2)] || null;
}

export function formatRate(rate) {
  if (rate == null || !Number.isFinite(rate)) return "--";
  const name = presetName(rate);
  return name ? `${rate} (${name})` : `${rate}`;
}

// -> { level, text } for the chip: Running / Paused / Not reporting / Unknown.
export function simState(sim) {
  if (!sim || sim.paused == null) return { level: "bad", text: "Unknown" };
  if (sim.paused) return { level: "warn", text: "Paused" };
  return sim.reporting ? { level: "ok", text: "Running" } : { level: "bad", text: "Not reporting" };
}

// A speed typed by hand -> { value } rounded to 2 decimals, or { error }.
export function parseRate(text, min, max) {
  const s = String(text ?? "").trim();
  if (!/^[0-9]*\.?[0-9]+$/.test(s)) return { error: "Enter a number like 0.12" };
  const v = Number(s);
  if (!(v >= min && v <= max)) return { error: `Speed must be between ${min} and ${max}` };
  return { value: Math.round(v * 100) / 100 };
}

export function minutesOf(hhmm) {
  const m = HHMM.exec(hhmm || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// -> null when fine, else the reason.
export function scheduleError(start, end) {
  if (minutesOf(start) == null || minutesOf(end) == null) return "Times must be HH:MM (24 h)";
  if (start === end) return "Start and end must be different";
  return null;
}

// Inside [start, end)? end before start = the window crosses midnight.
export function inWindow(minute, start, end) {
  const s = minutesOf(start);
  const e = minutesOf(end);
  return s < e ? minute >= s && minute < e : minute >= s || minute < e;
}

// Minute of the day (0..1439) at nowMs in the schedule's time zone. India: fixed +05:30; others: Intl.
export function localMinute(nowMs, tz) {
  const fixed = FIXED_OFFSETS[tz];
  if (fixed == null) {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(nowMs));
      const get = (t) => Number(parts.find((p) => p.type === t).value);
      return get("hour") * 60 + get("minute");
    } catch {
      // unknown zone: fall through to +05:30 like the server
    }
  }
  const m = Math.floor(nowMs / 60000) + (fixed ?? 330);
  return ((m % 1440) + 1440) % 1440;
}

export function tzLabel(tz) {
  return FIXED_OFFSETS[tz] != null ? "IST" : tz || "IST";
}

// -> null (schedule off / missing) or { kind: "pauses" | "starts", at: "HH:MM", inMin }.
export function nextChange(schedule, nowMs, tz) {
  if (!schedule || !schedule.enabled || scheduleError(schedule.start, schedule.end)) return null;
  const now = localMinute(nowMs, tz);
  const inside = inWindow(now, schedule.start, schedule.end);
  const at = inside ? schedule.end : schedule.start;
  const inMin = (minutesOf(at) - now + 1440) % 1440 || 1440;
  return { kind: inside ? "pauses" : "starts", at, inMin };
}

export function nextText(schedule, nowMs, tz) {
  if (!schedule) return "";
  if (!schedule.enabled) return "Schedule off: nothing is switched on or off by time.";
  const n = nextChange(schedule, nowMs, tz);
  if (!n) return "";
  const h = Math.floor(n.inMin / 60);
  const m = n.inMin % 60;
  const wait = h ? `${h} h${m ? ` ${m} min` : ""}` : `${m} min`;
  return `Next: ${n.kind} at ${n.at} ${tzLabel(tz)} (in ${wait})`;
}

// ---------- rendering ----------

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    node.append(c instanceof Node ? c : String(c));
  }
  return node;
}

// What the user typed and has not sent yet; survives the page's 30 s re-render.
const draft = { rate: null, enabled: null, start: null, end: null };

// Keeps the cursor in a field across a re-render (the old field is still in the page while the new one is built).
function keepFocus(input, field) {
  input.dataset.simField = field;
  if (document.activeElement?.dataset?.simField === field) queueMicrotask(() => input.focus());
  return input;
}

// status: status.simulator of the A1. ctx: { run(action, value), running (the page's state.running), nowMs }.
export function simulatorSection(sim, ctx) {
  const busy = Boolean(ctx.running);
  const mine = (action) => ctx.running && ctx.running.action === action;
  const st = simState(sim);
  const limits = sim.limits || { min: 0.05, max: 1, presets: [] };
  const error = el("div", { class: "sim-error small", role: "alert" });
  const fail = (text) => (error.textContent = text);

  // on / off
  const running = sim.paused === false;
  const toggle = el(
    "button",
    {
      type: "button",
      class: `sim-switch${running ? " on" : ""}${mine("sim-on") || mine("sim-off") ? " spinning" : ""}`,
      role: "switch",
      "aria-checked": running ? "true" : "false",
      "aria-label": "Simulator running",
      disabled: busy || null,
      onclick: () => ctx.run(running ? "sim-off" : "sim-on"),
    },
    el("span", { class: "sim-knob" }),
  );
  const head = el(
    "div",
    { class: "sim-head" },
    el("h3", {}, "Simulator"),
    el("span", { class: `pill ${st.level}` }, el("span", { class: `dot ${st.level}`, "aria-hidden": "true" }), st.text),
    el("span", { class: "grow" }),
    el("span", { class: "muted small" }, running ? "On" : "Off"),
    toggle,
  );

  // speed
  const presets = (limits.presets || []).map((r) =>
    el(
      "button",
      {
        type: "button",
        class: `chip-btn sim-preset${sim.rate === r ? " active" : ""}${mine("sim-rate") && ctx.running.value === r ? " spinning" : ""}`,
        disabled: busy || null,
        "aria-pressed": sim.rate === r ? "true" : "false",
        title: `Speed ${r}`,
        onclick: () => ctx.run("sim-rate", r),
      },
      presetName(r) || `${r}`,
      el("span", { class: "sim-preset-num" }, `${r}`),
    ),
  );
  const rateInput = keepFocus(
    el("input", {
      type: "number",
      class: "sim-input",
      inputmode: "decimal",
      step: "0.01",
      min: `${limits.min}`,
      max: `${limits.max}`,
      "aria-label": "Custom speed",
      placeholder: `${limits.min}-${limits.max}`,
      disabled: busy || null,
      oninput: (e) => (draft.rate = e.target.value),
    }),
    "rate",
  );
  rateInput.value = draft.rate ?? "";
  const setRate = () => {
    const r = parseRate(rateInput.value, limits.min, limits.max);
    if (r.error) return fail(r.error);
    draft.rate = null;
    ctx.run("sim-rate", r.value);
  };
  const speed = el(
    "div",
    { class: "sim-row" },
    el("div", { class: "sim-label" }, "Speed", el("span", { class: "sim-now" }, formatRate(sim.rate))),
    el("div", { class: "sim-controls" }, presets, el("span", { class: "sim-custom" }, rateInput, el("button", { type: "button", class: "chip-btn", disabled: busy || null, onclick: setRate }, "Set"))),
  );

  // schedule
  const saved = sim.schedule || { enabled: false, start: "09:00", end: "23:00" };
  const tz = sim.tz || "Asia/Kolkata";
  const enabled = keepFocus(el("input", { type: "checkbox", disabled: busy || null, onchange: (e) => (draft.enabled = e.target.checked) }), "enabled");
  enabled.checked = draft.enabled ?? Boolean(saved.enabled);
  const timeInput = (field, label) => {
    const input = keepFocus(el("input", { type: "time", class: "sim-input", step: "60", "aria-label": label, disabled: busy || null, oninput: (e) => (draft[field] = e.target.value) }), field);
    input.value = draft[field] ?? saved[field] ?? "";
    return input;
  };
  const start = timeInput("start", "Start time");
  const end = timeInput("end", "End time");
  const save = () => {
    const why = scheduleError(start.value, end.value);
    if (why) return fail(why);
    draft.enabled = draft.start = draft.end = null;
    ctx.run("sim-schedule", { enabled: enabled.checked, start: start.value, end: end.value });
  };
  const last = sim.schedule_state?.last_applied;
  const schedule = el(
    "div",
    { class: "sim-row" },
    el("label", { class: "sim-label sim-check" }, enabled, "Run only between"),
    el(
      "div",
      { class: "sim-controls" },
      start,
      el("span", { class: "muted small" }, "to"),
      end,
      el("span", { class: "muted small" }, tzLabel(tz)),
      el("button", { type: "button", class: `chip-btn${mine("sim-schedule") ? " spinning" : ""}`, disabled: busy || null, onclick: save }, mine("sim-schedule") ? "Saving..." : "Save"),
    ),
    el("div", { class: "muted small sim-next" }, nextText(saved, ctx.nowMs, tz)),
    last ? el("div", { class: "muted small" }, `Last change by the schedule: ${last.paused ? "paused" : "started"} at ${last.local} ${tzLabel(tz)}`) : null,
  );

  return el(
    "section",
    { class: "block sim" },
    head,
    speed,
    schedule,
    sim.error ? el("div", { class: "sim-error small" }, `Could not read the simulator: ${sim.error}`) : null,
    error,
  );
}
