"use strict";

// ── Helpers ──────────────────────────────────────────────────────────
const pad = n => String(n).padStart(2, "0");
const ymdLocal = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function parseYmd(s) {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}
function addDays(d, n) {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x;
}
function ymdUTC(d) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function dateObj(s) {
  const [y, m, d] = s.split("-").map(Number);
  return { year: y, month: m, day: d };
}
function civilToYmd(o) {
  return `${o.year}-${pad(o.month)}-${pad(o.day)}`;
}
function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
// Durations come back as protobuf-style strings, e.g. "3278s".
function durationSecs(v) {
  return num(String(v == null ? "" : v).replace(/s$/, ""));
}
// "YYYY-MM-DD" -> "Mon D" for compact axis labels.
function shortDate(ymd) {
  const d = parseYmd(ymd);
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
}

// ── API access (all calls go through the local proxy at /api) ────────
async function apiGet(path) {
  const r = await fetch("/api" + path);
  if (!r.ok) throw new Error(`GET ${path} → ${r.status}`);
  return r.json();
}
async function apiPost(path, body) {
  const r = await fetch("/api" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`POST ${path} → ${r.status}`);
  return r.json();
}

// Fetch dataPoints for a list-type, following nextPageToken up to maxPages.
async function listPoints(typeId, filter, maxPages = 12) {
  const base = `/users/me/dataTypes/${typeId}/dataPoints?filter=${encodeURIComponent(filter)}`;
  let out = [], token = null, page = 0;
  do {
    const url = token ? `${base}&pageToken=${encodeURIComponent(token)}` : base;
    const d = await apiGet(url);
    out = out.concat(d.dataPoints || []);
    token = d.nextPageToken;
    page++;
  } while (token && page < maxPages);
  return out;
}

// Fetch daily totals via the :dailyRollUp endpoint. `toExcl` is exclusive.
async function dailyRollup(typeId, fromYmd, toExclYmd) {
  const d = await apiPost(`/users/me/dataTypes/${typeId}/dataPoints:dailyRollUp`, {
    range: { start: { date: dateObj(fromYmd) }, end: { date: dateObj(toExclYmd) } },
  });
  return d.rollupDataPoints || [];
}

// Filter-expression builders (mirror the Health API filter grammar).
const fInterval = (fn, from, toExcl) =>
  `${fn}.interval.civil_start_time >= "${from}T00:00:00" AND ${fn}.interval.civil_start_time < "${toExcl}T00:00:00"`;
const fSample = (fn, from, toExcl) =>
  `${fn}.sample_time.physical_time >= "${from}T00:00:00Z" AND ${fn}.sample_time.physical_time < "${toExcl}T00:00:00Z"`;
const fDaily = (fn, from, toExcl) =>
  `${fn}.date >= "${from}" AND ${fn}.date < "${toExcl}"`;

// ── Chart factory ────────────────────────────────────────────────────
const COLORS = {
  blue: "#5b9bff", green: "#4ecb8d", amber: "#f0b34a",
  red: "#ef6b73", violet: "#a987ff", teal: "#3fc6c6", grey: "#566074",
};
Chart.defaults.color = "#8b94a6";
Chart.defaults.borderColor = "#2b3340";
Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;

const charts = [];
function makeChart(canvas, type, data, scales) {
  const c = new Chart(canvas, {
    type,
    data,
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { intersect: false, mode: "index" },
      plugins: { legend: { display: data.datasets.length > 1 } },
      scales: scales || { y: { beginAtZero: true } },
    },
  });
  charts.push(c);
}

// ── Card scaffolding ─────────────────────────────────────────────────
function card(title, desc) {
  const el = document.createElement("div");
  el.className = "card";
  el.innerHTML =
    `<div class="card-head"><h3>${title}</h3><span class="stat"></span></div>` +
    (desc ? `<p class="desc">${desc}</p>` : "") +
    `<div class="body"><div class="empty">Loading…</div></div>`;
  document.getElementById("grid").appendChild(el);
  return {
    el,
    setStat: t => { el.querySelector(".stat").textContent = t; },
    canvas() {
      const b = el.querySelector(".body");
      b.innerHTML = `<div class="chart-wrap"><canvas></canvas></div>`;
      return b.querySelector("canvas");
    },
    body: () => el.querySelector(".body"),
    empty: msg => { el.querySelector(".body").innerHTML = `<div class="empty">${msg}</div>`; },
    fail: msg => { el.classList.add("err"); el.querySelector(".body").innerHTML = `<div class="empty">${msg}</div>`; },
  };
}

// ── Summary tiles ────────────────────────────────────────────────────
const metrics = {};
function renderSummary() {
  const tiles = [
    { label: "Avg daily steps", v: metrics.steps, fmt: v => Math.round(v).toLocaleString() },
    { label: "Avg resting HR", v: metrics.restingHr, fmt: v => `${Math.round(v)} <small>bpm</small>` },
    { label: "Avg sleep", v: metrics.sleep, fmt: v => `${(v / 60).toFixed(1)} <small>h</small>` },
    { label: "Latest weight", v: metrics.weight, fmt: v => `${v.toFixed(1)} <small>kg</small>` },
  ];
  document.getElementById("summary").innerHTML = tiles.map(t =>
    `<div class="tile"><div class="label">${t.label}</div>` +
    `<div class="value">${t.v == null ? "&mdash;" : t.fmt(t.v)}</div></div>`
  ).join("");
}

// ── Cards ────────────────────────────────────────────────────────────
// Each card is async (range) => void; it renders into its own card element.

async function cardSteps(r) {
  const c = card("Daily Steps", "Daily step totals (:dailyRollUp)");
  try {
    const pts = await dailyRollup("steps", r.from, r.toExcl);
    const rows = pts
      .map(p => ({ date: civilToYmd(p.civilStartTime.date), v: num(p.steps && p.steps.countSum) }))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!rows.length) return c.empty("No data in range");
    const avg = rows.reduce((s, x) => s + x.v, 0) / rows.length;
    metrics.steps = avg;
    c.setStat(`${Math.round(avg).toLocaleString()} avg`);
    makeChart(c.canvas(), "bar", {
      labels: rows.map(x => shortDate(x.date)),
      datasets: [{ label: "Steps", data: rows.map(x => x.v), backgroundColor: COLORS.blue }],
    });
  } catch (e) { c.fail(e.message); }
}

async function cardDistance(r) {
  const c = card("Daily Distance", "Daily distance in km (:dailyRollUp)");
  try {
    const pts = await dailyRollup("distance", r.from, r.toExcl);
    const rows = pts
      .map(p => ({ date: civilToYmd(p.civilStartTime.date), v: num(p.distance && p.distance.millimetersSum) / 1e6 }))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!rows.length) return c.empty("No data in range");
    const total = rows.reduce((s, x) => s + x.v, 0);
    metrics.distanceTotal = total;
    c.setStat(`${total.toFixed(1)} km total`);
    makeChart(c.canvas(), "bar", {
      labels: rows.map(x => shortDate(x.date)),
      datasets: [{ label: "km", data: rows.map(x => +x.v.toFixed(2)), backgroundColor: COLORS.teal }],
    });
  } catch (e) { c.fail(e.message); }
}

async function cardRestingHr(r) {
  const c = card("Resting Heart Rate", "Daily resting HR");
  try {
    const pts = await listPoints("daily-resting-heart-rate", fDaily("daily_resting_heart_rate", r.from, r.toExcl));
    const rows = pts
      .map(p => p.dailyRestingHeartRate)
      .filter(Boolean)
      .map(d => ({ date: civilToYmd(d.date), v: num(d.beatsPerMinute) }))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (!rows.length) return c.empty("No data in range");
    const avg = rows.reduce((s, x) => s + x.v, 0) / rows.length;
    metrics.restingHr = avg;
    c.setStat(`${Math.round(avg)} bpm avg`);
    makeChart(c.canvas(), "line", {
      labels: rows.map(x => shortDate(x.date)),
      datasets: [{
        label: "bpm", data: rows.map(x => x.v),
        borderColor: COLORS.red, backgroundColor: "transparent", tension: 0.3, pointRadius: 3,
      }],
    }, { y: { beginAtZero: false } });
  } catch (e) { c.fail(e.message); }
}

async function cardHeartRate(r) {
  const c = card("Heart Rate (intraday)", "Per-minute samples, last 2 days of range");
  try {
    const from = ymdUTC(addDays(parseYmd(r.toExcl), -2));
    let pts = await listPoints("heart-rate", fSample("heart_rate", from, r.toExcl), 40);
    pts = pts
      .map(p => p.heartRate)
      .filter(h => h && h.sampleTime)
      .map(h => ({ t: h.sampleTime.physicalTime, v: num(h.beatsPerMinute) }))
      .sort((a, b) => a.t.localeCompare(b.t));
    if (!pts.length) return c.empty("No data in range");
    // Downsample so the line stays responsive.
    const step = Math.ceil(pts.length / 600);
    const slim = pts.filter((_, i) => i % step === 0);
    const lo = Math.min(...pts.map(p => p.v)), hi = Math.max(...pts.map(p => p.v));
    c.setStat(`${lo}–${hi} bpm`);
    makeChart(c.canvas(), "line", {
      labels: slim.map(p => p.t.slice(5, 16).replace("T", " ")),
      datasets: [{
        label: "bpm", data: slim.map(p => p.v),
        borderColor: COLORS.red, backgroundColor: "rgba(239,107,115,0.12)",
        fill: true, tension: 0.2, pointRadius: 0, borderWidth: 1.5,
      }],
    }, { y: { beginAtZero: false }, x: { ticks: { maxTicksLimit: 8 } } });
  } catch (e) { c.fail(e.message); }
}

const SLEEP_STAGES = [
  { key: "DEEP", color: COLORS.violet },
  { key: "REM", color: COLORS.blue },
  { key: "LIGHT", color: COLORS.teal },
  { key: "AWAKE", color: COLORS.grey },
];

async function cardSleep(r) {
  const c = card("Sleep Stages", "Minutes per stage, per night");
  try {
    const pts = await listPoints("sleep", `sleep.interval.civil_end_time >= "${r.from}T00:00:00" AND sleep.interval.civil_end_time < "${r.toExcl}T00:00:00"`);
    const byNight = {};
    for (const p of pts) {
      const s = p.sleep;
      if (!s || !s.interval) continue;
      const night = s.interval.endTime.slice(0, 10);
      const acc = byNight[night] || (byNight[night] = { DEEP: 0, REM: 0, LIGHT: 0, AWAKE: 0, asleep: 0 });
      const sum = s.summary || {};
      acc.asleep += num(sum.minutesAsleep);
      for (const st of sum.stagesSummary || []) {
        if (st.type in acc) acc[st.type] += num(st.minutes);
      }
    }
    const nights = Object.keys(byNight).sort();
    if (!nights.length) return c.empty("No data in range");
    const avg = nights.reduce((s, n) => s + byNight[n].asleep, 0) / nights.length;
    metrics.sleep = avg;
    c.setStat(`${(avg / 60).toFixed(1)} h avg asleep`);
    makeChart(c.canvas(), "bar", {
      labels: nights.map(shortDate),
      datasets: SLEEP_STAGES.map(st => ({
        label: st.key, backgroundColor: st.color,
        data: nights.map(n => byNight[n][st.key]),
      })),
    }, { x: { stacked: true }, y: { stacked: true, beginAtZero: true, title: { display: true, text: "minutes" } } });
  } catch (e) { c.fail(e.message); }
}

async function cardWeight(r) {
  const c = card("Weight", "Body weight in kg");
  try {
    const pts = await listPoints("weight", fSample("weight", r.from, r.toExcl));
    const rows = pts
      .map(p => p.weight)
      .filter(w => w && w.sampleTime)
      .map(w => ({ t: w.sampleTime.physicalTime, v: num(w.weightGrams) / 1000 }))
      .sort((a, b) => a.t.localeCompare(b.t));
    if (!rows.length) return c.empty("No data in range");
    metrics.weight = rows[rows.length - 1].v;
    c.setStat(`${rows[rows.length - 1].v.toFixed(1)} kg latest`);
    makeChart(c.canvas(), "line", {
      labels: rows.map(x => shortDate(x.t.slice(0, 10))),
      datasets: [{
        label: "kg", data: rows.map(x => +x.v.toFixed(2)),
        borderColor: COLORS.green, backgroundColor: "transparent", tension: 0.3, pointRadius: 3,
      }],
    }, { y: { beginAtZero: false } });
  } catch (e) { c.fail(e.message); }
}

async function cardHrv(r) {
  const c = card("Heart Rate Variability", "Daily average HRV (ms), from the API's daily summary");
  try {
    const pts = await listPoints("daily-heart-rate-variability",
      fDaily("daily_heart_rate_variability", r.from, r.toExcl));
    const rows = pts
      .map(p => p.dailyHeartRateVariability)
      .filter(Boolean)
      .map(h => ({ d: civilToYmd(h.date), v: num(h.averageHeartRateVariabilityMilliseconds) }))
      .sort((a, b) => a.d.localeCompare(b.d));
    if (!rows.length) return c.empty("No data in range");
    const avg = rows.reduce((s, x) => s + x.v, 0) / rows.length;
    c.setStat(`${avg.toFixed(0)} ms avg`);
    makeChart(c.canvas(), "line", {
      labels: rows.map(x => shortDate(x.d)),
      datasets: [{
        label: "ms", data: rows.map(x => x.v),
        borderColor: COLORS.violet, backgroundColor: "rgba(169,135,255,0.12)",
        fill: true, tension: 0.3, pointRadius: 2,
      }],
    }, { y: { beginAtZero: false } });
  } catch (e) { c.fail(e.message); }
}

async function cardAzm(r) {
  const c = card("Active Zone Minutes", "Daily total AZM");
  try {
    const pts = await listPoints("active-zone-minutes", fInterval("active_zone_minutes", r.from, r.toExcl), 30);
    const byDay = {};
    for (const p of pts) {
      const a = p.activeZoneMinutes;
      if (!a || !a.interval || !a.interval.civilStartTime) continue;
      const day = civilToYmd(a.interval.civilStartTime.date);
      byDay[day] = (byDay[day] || 0) + num(a.activeZoneMinutes);
    }
    const days = Object.keys(byDay).sort();
    if (!days.length) return c.empty("No data in range");
    const avg = days.reduce((s, d) => s + byDay[d], 0) / days.length;
    c.setStat(`${Math.round(avg)} min/day avg`);
    makeChart(c.canvas(), "bar", {
      labels: days.map(shortDate),
      datasets: [{ label: "AZM", data: days.map(d => byDay[d]), backgroundColor: COLORS.amber }],
    });
  } catch (e) { c.fail(e.message); }
}

// Cardio Load is NOT a native Health API metric — it is derived here.
// Each Active Zone Minutes interval reports a heart-rate zone and an
// already-zone-weighted value (1 for fat-burn, 2 for cardio/peak — Fitbit's
// own AZM model). We multiply that by a cardiovascular-stress weight per zone
// so higher zones count disproportionately, then sum per day. The 7-day
// trailing mean is overlaid as a chronic-load trend line.
const CARDIO_ZONE_WEIGHT = { FAT_BURN: 1, CARDIO: 2, PEAK: 3 };

async function cardCardioLoad(r) {
  const c = card("Cardio Load",
    "Derived: Σ (AZM value × zone weight) per day — fat-burn ×1, cardio ×2, peak ×3");
  try {
    const pts = await listPoints("active-zone-minutes", fInterval("active_zone_minutes", r.from, r.toExcl), 30);
    const byDay = {};
    for (const p of pts) {
      const a = p.activeZoneMinutes;
      if (!a || !a.interval || !a.interval.civilStartTime) continue;
      const day = civilToYmd(a.interval.civilStartTime.date);
      const weight = CARDIO_ZONE_WEIGHT[a.heartRateZone] || 1;
      byDay[day] = (byDay[day] || 0) + num(a.activeZoneMinutes) * weight;
    }
    const days = Object.keys(byDay).sort();
    if (!days.length) return c.empty("No data in range");
    const daily = days.map(d => byDay[d]);
    const rolling = daily.map((_, i) => {
      const win = daily.slice(Math.max(0, i - 6), i + 1);
      return +(win.reduce((s, x) => s + x, 0) / win.length).toFixed(1);
    });
    const avg = daily.reduce((s, x) => s + x, 0) / daily.length;
    metrics.cardioLoad = avg;
    c.setStat(`${Math.round(avg)} avg/day`);
    makeChart(c.canvas(), "bar", {
      labels: days.map(shortDate),
      datasets: [
        { label: "Daily load", data: daily, backgroundColor: COLORS.red, order: 2 },
        {
          type: "line", label: "7-day avg", data: rolling,
          borderColor: COLORS.amber, backgroundColor: "transparent",
          tension: 0.3, pointRadius: 0, borderWidth: 2, order: 1,
        },
      ],
    });
  } catch (e) { c.fail(e.message); }
}

async function cardSpo2(r) {
  const c = card("Blood Oxygen", "SpO₂ saturation samples (%)");
  try {
    const pts = await listPoints("oxygen-saturation", fSample("oxygen_saturation", r.from, r.toExcl), 20);
    const rows = pts
      .map(p => p.oxygenSaturation)
      .filter(o => o && o.sampleTime)
      .map(o => ({ t: o.sampleTime.physicalTime, v: num(o.percentage != null ? o.percentage : o.oxygenSaturationPercentage) }))
      .sort((a, b) => a.t.localeCompare(b.t));
    if (!rows.length) return c.empty("No SpO₂ data in range");
    c.setStat(`${rows.length} readings`);
    makeChart(c.canvas(), "line", {
      labels: rows.map(x => shortDate(x.t.slice(0, 10))),
      datasets: [{
        label: "%", data: rows.map(x => x.v),
        borderColor: COLORS.blue, backgroundColor: "transparent", tension: 0.3, pointRadius: 2,
      }],
    }, { y: { beginAtZero: false } });
  } catch (e) { c.fail(e.message); }
}

async function cardExercise(r) {
  const c = card("Exercise Sessions", "Workouts in range");
  try {
    const pts = await listPoints("exercise", fInterval("exercise", r.from, r.toExcl));
    const rows = pts
      .map(p => p.exercise)
      .filter(Boolean)
      .map(e => {
        const m = e.metricsSummary || {};
        return {
          date: e.interval.startTime.slice(0, 10),
          name: e.displayName || e.exerciseType || "Workout",
          mins: Math.round(durationSecs(e.activeDuration) / 60),
          km: num(m.distanceMillimeters) / 1e6,
          kcal: num(m.caloriesKcal),
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
    if (!rows.length) return c.empty("No sessions in range");
    metrics.workouts = rows.length;
    c.setStat(`${rows.length} sessions`);
    const body = c.body();
    body.innerHTML =
      `<div class="scroll"><table><thead><tr>` +
      `<th>Date</th><th>Activity</th><th class="num">Min</th><th class="num">km</th><th class="num">kcal</th>` +
      `</tr></thead><tbody>` +
      rows.map(x =>
        `<tr><td>${shortDate(x.date)}</td><td>${x.name}</td>` +
        `<td class="num">${x.mins}</td><td class="num">${x.km ? x.km.toFixed(2) : "&mdash;"}</td>` +
        `<td class="num">${x.kcal || "&mdash;"}</td></tr>`
      ).join("") +
      `</tbody></table></div>`;
  } catch (e) { c.fail(e.message); }
}

const CARDS = [
  cardSteps, cardDistance, cardRestingHr, cardHeartRate, cardSleep,
  cardWeight, cardHrv, cardAzm, cardCardioLoad, cardSpo2, cardExercise,
];

// One-line narrative summary above the tiles, composed from card metrics.
function renderBlurb(range, dayCount) {
  const parts = [];
  if (metrics.steps != null) parts.push(`~${Math.round(metrics.steps).toLocaleString()} steps/day`);
  if (metrics.distanceTotal != null) parts.push(`${metrics.distanceTotal.toFixed(0)} km logged`);
  if (metrics.restingHr != null) parts.push(`resting HR ~${Math.round(metrics.restingHr)} bpm`);
  if (metrics.sleep != null) parts.push(`${(metrics.sleep / 60).toFixed(1)} h sleep/night`);
  if (metrics.cardioLoad != null) parts.push(`cardio load ~${Math.round(metrics.cardioLoad)}/day`);
  if (metrics.workouts != null) parts.push(`${metrics.workouts} workouts`);
  const el = document.getElementById("blurb");
  el.textContent = parts.length
    ? `Across ${dayCount} days (${range.from} → ${range.to}): ${parts.join(" · ")}.`
    : "";
}

// ── Orchestration ────────────────────────────────────────────────────
async function refresh() {
  const fromEl = document.getElementById("from");
  const toEl = document.getElementById("to");
  const btn = document.getElementById("refresh");
  const status = document.getElementById("status");

  const range = {
    from: fromEl.value,
    to: toEl.value,
    toExcl: ymdUTC(addDays(parseYmd(toEl.value), 1)),
  };
  if (range.from > range.to) { status.textContent = "‘From’ must be on or before ‘To’."; return; }

  charts.splice(0).forEach(c => c.destroy());
  document.getElementById("grid").innerHTML = "";
  for (const k in metrics) delete metrics[k];
  document.getElementById("blurb").textContent = "";
  renderSummary();
  btn.disabled = true;
  status.textContent = `Loading ${range.from} → ${range.to}…`;

  await Promise.all(CARDS.map(fn => fn(range)));

  const dayCount = Math.round((parseYmd(range.to) - parseYmd(range.from)) / 864e5) + 1;
  renderSummary();
  renderBlurb(range, dayCount);
  btn.disabled = false;
  status.textContent = `Showing ${range.from} → ${range.to}.`;
}

function init() {
  const today = new Date();
  document.getElementById("to").value = ymdLocal(today);
  const from = new Date(today);
  from.setDate(from.getDate() - 29);
  document.getElementById("from").value = ymdLocal(from);
  document.getElementById("refresh").addEventListener("click", refresh);
  renderSummary();
  refresh();
}

init();
