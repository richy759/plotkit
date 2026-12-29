/*
 * Plotkit: history charts for Home Assistant dashboards, drawn with Apache
 * ECharts. https://github.com/richy759/plotkit
 *
 * Takes an apexcharts-card configuration unchanged: change the type to
 * custom:plotkit-card. It reads the subset of options listed in HANDLED
 * below. Any other key is listed at the foot of the card as "not drawn", so
 * the gaps show at a glance (show_ignored: false hides the list).
 *
 * Data comes from the frontend's own websocket: history/history_during_period
 * for plain series, recorder/statistics_during_period for `statistics:`. It
 * refetches every update_interval (default 5 min), and between refetches adds
 * each state change and regroups, so the chart and header follow live.
 *
 * Deliberate differences from apexcharts-card (see the README):
 *  - group_by buckets stop at now: no flat line into the future.
 *  - Values written in the first seconds of the window (a daily or monthly
 *    total resetting at midnight) are the state the chart starts from.
 *  - Options apexcharts-card ignores are drawn as written: stacked,
 *    color_threshold, apex_config.colors, apex_config.yaxis beside yaxis.
 *  - One option of its own, `ignore_brief`, drops short-lived glitches.
 *
 * Apache ECharts (Apache-2.0) is vendored beside this file as
 * echarts.esm.min.js, with its LICENSE and NOTICE.
 */

const VERSION = "0.3.0-beta.3";

// ---------------------------------------------------------------- helpers
// Pure functions, no DOM: covered by test/helpers.test.js.

const UNIT_MS = {
  ms: 1, s: 1e3, sec: 1e3, second: 1e3, seconds: 1e3,
  m: 60e3, min: 60e3, minute: 60e3, minutes: 60e3,
  h: 3600e3, hour: 3600e3, hours: 3600e3,
  d: 86400e3, day: 86400e3, days: 86400e3,
  w: 604800e3, week: 604800e3, weeks: 604800e3,
  mo: 2629800e3, month: 2629800e3, months: 2629800e3,      // a twelfth of a year
  y: 31557600e3, year: 31557600e3, years: 31557600e3,      // 365.25 days
};

function parseDuration(text) {
  if (text === undefined || text === null || text === "") return null;
  const m = String(text).trim().match(/^([+-]?\d+(?:\.\d+)?)\s*([a-z]+)$/i);
  if (!m || !(m[2].toLowerCase() in UNIT_MS)) throw new Error(`bad duration: ${text}`);
  return parseFloat(m[1]) * UNIT_MS[m[2].toLowerCase()];
}

function startOf(ms, unit) {
  const d = new Date(ms);
  switch (unit) {
    case "minute": d.setSeconds(0, 0); break;
    case "hour": d.setMinutes(0, 0, 0); break;
    case "day": d.setHours(0, 0, 0, 0); break;
    case "week": d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); break;
    case "month": d.setHours(0, 0, 0, 0); d.setDate(1); break;
    case "year": d.setHours(0, 0, 0, 0); d.setMonth(0, 1); break;
    default: throw new Error(`bad span unit: ${unit}`);
  }
  return d.getTime();
}

function addUnit(ms, unit) {
  const d = new Date(ms);
  switch (unit) {
    case "minute": return ms + 60e3;
    case "hour": return ms + 3600e3;
    case "day": d.setDate(d.getDate() + 1); break;
    case "week": d.setDate(d.getDate() + 7); break;
    case "month": d.setMonth(d.getMonth() + 1); break;
    case "year": d.setFullYear(d.getFullYear() + 1); break;
    default: throw new Error(`bad span unit: ${unit}`);
  }
  return d.getTime();
}

// The same number of units on in local time: days, weeks, months and years
// follow the calendar (a day is 23 or 25 hours when the clocks change, a
// month 28 to 31 days), and "24h" counts as a day. A day the month lacks
// becomes its last one. Anything else (minutes, hours, 1.5d) is a fixed
// length of time.
const CALENDAR_UNIT = { d: "day", w: "week", m: "month", y: "year" };
function addDuration(ms, text, times = 1) {
  const fixed = parseDuration(text);   // throws on nonsense
  if (fixed === null) return ms;
  const m = String(text).trim().match(/^([+-]?\d+(?:\.\d+)?)\s*([a-z]+)$/i);
  let n = parseFloat(m[1]), unit = m[2].toLowerCase();
  if (UNIT_MS[unit] === UNIT_MS.h && n % 24 === 0) { n /= 24; unit = "d"; }
  if (!Number.isInteger(n) || UNIT_MS[unit] < UNIT_MS.d) return ms + fixed * times;
  n *= times;
  const d = new Date(ms);
  switch (CALENDAR_UNIT[unit[0]]) {
    case "day": d.setDate(d.getDate() + n); break;
    case "week": d.setDate(d.getDate() + 7 * n); break;
    default: {
      const day = d.getDate();
      d.setDate(1);
      d.setMonth(d.getMonth() + (unit[0] === "y" ? 12 * n : n));
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    }
  }
  return d.getTime();
}

// apexcharts-card's window: span.start pins the start to the start of the
// unit; span.end pins the end to the end of it; otherwise it ends now.
// A pinned window follows the calendar (addDuration): "1month" from the
// start of December ends with December.
function chartWindow(config, now) {
  const span = config.graph_span || "24h";
  const sp = config.span || {};
  let start, end;
  if (sp.start) {
    const from = startOf(now, sp.start);
    start = addDuration(from, sp.offset);
    end = addDuration(addDuration(from, span), sp.offset);
  } else if (sp.end) {
    const to = addUnit(startOf(now, sp.end), sp.end);
    end = addDuration(to, sp.offset);
    start = addDuration(addDuration(to, span, -1), sp.offset);
  } else {
    end = now + (parseDuration(sp.offset) || 0);
    start = end - parseDuration(span);
  }
  return { start, end };
}

// A group_by duration for groupBy. In a pinned window: where bucket k starts,
// following the calendar, counted from the pinned day (or month) and then
// shifted by span.offset. A rolling window is a fixed length of time, so its
// buckets are too. now: the time the window was worked out for.
function bucketStep(config, duration, now) {
  const fixed = parseDuration(duration), sp = config.span || {};
  if (!(fixed > 0) || !(sp.start || sp.end)) return fixed;
  const from = sp.start ? startOf(now, sp.start)
    : addDuration(addUnit(startOf(now, sp.end), sp.end), config.graph_span || "24h", -1);
  return (k) => addDuration(addDuration(from, duration, k), sp.offset);
}

const AGG = {
  avg: (v) => v.reduce((a, b) => a + b, 0) / v.length,
  min: (v) => Math.min(...v),
  max: (v) => Math.max(...v),
  first: (v) => v[0],
  last: (v) => v[v.length - 1],
  sum: (v) => v.reduce((a, b) => a + b, 0),
  delta: (v) => v[v.length - 1] - v[0],
  median: (v) => {
    const s = [...v].sort((a, b) => a - b), k = s.length >> 1;
    return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
  },
};

// A sensor that resets at a boundary (a daily or monthly total at midnight)
// often writes the old period's figure again a few milliseconds after the
// boundary, before the reset lands. Anything this close after the window
// start counts as the state the window starts from, so it is not drawn as a
// spike at the start of the chart. A series can set its own (start_settle),
// for a sensor that resets later than that.
const START_SETTLE_MS = 2000;

// points: [[ms, number|null]] sorted by time. Buckets start at `start`
// (as apexcharts-card does: the span start sets the grid) and each plots one
// value at the bucket start. An empty bucket holds the last state seen
// (fill: last), stops at `now`, and a null (unavailable) leaves a gap.
// duration: ms, or a function giving the start of bucket k (bucketStep).
function groupBy(points, start, end, now, duration, func, fill, settleMs = START_SETTLE_MS) {
  const agg = AGG[func];
  if (!agg) throw new Error(`unsupported group_by func: ${func}`);
  const edge = typeof duration === "function" ? duration : (k) => start + k * duration;
  if (!(edge(1) > edge(0))) throw new Error("group_by.duration must be more than 0");
  const out = [];
  let i = 0, held = null;
  // The state at (or just after, see START_SETTLE_MS) the window start is
  // only carried forward: it belongs to the time before the window (last
  // month's total, on a month chart), so it must not be averaged or maxed
  // into the first bucket.
  while (i < points.length && points[i][0] <= start + settleMs) held = points[i++][1];
  for (let k = 0, t = start, next; t < end && t <= now; t = next) {
    next = edge(++k);
    const vals = [];
    let sawNull = false;
    while (i < points.length && points[i][0] < next) {
      const v = points[i++][1];
      if (v === null) sawNull = true; else vals.push(v);
      held = v;
    }
    if (vals.length) out.push([t, agg(vals)]);
    else if (sawNull || fill === "null") out.push([t, null]);
    else if (fill === "zero") out.push([t, 0]);
    else if (held !== null) out.push([t, held]);
  }
  return out;
}

// The same rule for a series drawn without group_by: everything up to
// START_SETTLE_MS after the start becomes one point at the start, holding
// the last of those values. Without it a daily total's line rises straight
// up to yesterday's figure at 00:00.
function settleStart(points, start, settleMs = START_SETTLE_MS) {
  let k = 0;
  while (k < points.length && points[k][0] <= start + settleMs) k++;
  if (k === 0) return points;
  return [[start, points[k - 1][1]], ...points.slice(k)];
}

// ignore_brief: drop states that lasted less than `ms` before the next one,
// such as the bogus values a template sensor can show for a second while
// Home Assistant restarts (0.94 -> -0.74 -> 0 -> 0.93), or a blip while two
// sensors it adds up update one after the other. The newest point is kept:
// it is still current. Off unless a series sets it; on a sensor that really
// changes every few seconds (power, energy counters) it would throw away
// real data.
function dropBrief(points, ms) {
  if (!ms || points.length < 2) return points;
  return points.filter((p, k) => k === points.length - 1 || points[k + 1][0] - p[0] >= ms);
}

// A state as a number, or null when it is not one (unavailable, unknown).
function toNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : null;
}

// history/history_during_period minimal response -> [[ms, number|null]].
// `value` turns the raw state string into the plotted number.
function historyPoints(rows, value = toNumber) {
  return (rows || []).map((r) => {
    const ts = (r.lu !== undefined ? r.lu : r.lc) * 1000;
    return [ts, value(r.s)];
  });
}

// A refresh fetches only the history since the last one (less a margin for
// states the recorder had not yet written). Keep the points from before
// `since`, then add the fetched ones: the first fetched row is the state at
// `since`, so the line carries on unbroken. That row is not a change: when
// it repeats the state already held it is dropped, or each refresh would add
// one more point (and an extra value in an avg bucket). Points at or after
// `since` (the live states added between fetches, the "now" point) are
// replaced. Points before `start` (a rolling window has moved on) are
// dropped, the last of them kept as the state at `start`, as a full fetch
// would give it.
function mergeTail(old, fresh, since, start) {
  const out = old.filter((p) => p[0] < since);
  fresh.forEach(([t, v], k) => {
    if (k === 0 && t <= since && out.length && out[out.length - 1][1] === v) return;
    out.push([Math.max(t, since), v]);
  });
  let k = -1;
  while (k + 1 < out.length && out[k + 1][0] <= start) k++;
  if (k > 0) out.splice(0, k);
  if (k >= 0 && out[0][0] < start) out[0] = [start, out[0][1]];
  return out;
}

// recorder/statistics_during_period -> [[ms, number]], placed like
// apexcharts-card's statistics.align (start | middle | end; default middle).
function statisticsPoints(rows, type, align) {
  return (rows || []).map((r) => {
    const s = typeof r.start === "number" ? r.start : Date.parse(r.start);
    const e = typeof r.end === "number" ? r.end : Date.parse(r.end);
    const t = align === "start" ? s : align === "end" ? e : (s + e) / 2;
    const v = r[type];
    return [t, v === null || v === undefined ? null : Number(v)];
  });
}

// data_generator, as in apexcharts-card: an async function body given
// (entity, start, end, hass, moment, variables) that returns the series'
// points, in place of its history. start and end are Dates (the chart's
// window); moment is not provided here, variables is {}.
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function makeGenerator(body) {
  if (!body) return null;
  return new AsyncFunction("entity", "start", "end", "hass", "moment", "variables", `"use strict";\n${body}`);
}

// What a data_generator returned, as [[ms, number|null]] in time order:
// [x, y] or {x, y} points, x a number (ms), a Date or a date string, y a
// number or a numeric string. Points without a readable time are dropped;
// nothing returned is no points.
function generatedPoints(result) {
  if (result === null || result === undefined) return [];
  if (!Array.isArray(result)) throw new Error("data_generator must return a list of [time, value] points");
  const out = [];
  for (const p of result) {
    const [x, y] = Array.isArray(p) ? p : p && typeof p === "object" ? [p.x, p.y] : [];
    const t = typeof x === "number" ? x : x instanceof Date ? x.getTime() : typeof x === "string" ? Date.parse(x) : NaN;
    if (Number.isFinite(t)) out.push([t, toNumber(y)]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

function makeTransform(body) {
  if (!body) return null;
  // apexcharts-card's signature: (x, hass, entity), body returns the value.
  return new Function("x", "hass", "entity", body);
}

// `entities` stands in for `series`, as in apexcharts-card: auto-entities
// fills `entities` with the sensors it matched (and the card's own `series`
// is then usually empty). An entry may be a bare entity id.
function withSeries(config) {
  if (!config) return config;
  const out = Object.assign({}, config);
  if (out.entities) { out.series = out.entities; delete out.entities; }
  if (Array.isArray(out.series))
    out.series = out.series.map((s) => (typeof s === "string" ? { entity: s } : s));
  return out;
}

function mergeSeries(all, s) {
  const out = Object.assign({}, all || {}, s);
  if (all && all.group_by && s.group_by) out.group_by = Object.assign({}, all.group_by, s.group_by);
  if (all && all.show && s.show) out.show = Object.assign({}, all.show, s.show);
  return out;
}

// Every config path this card draws; anything else is listed as not drawn.
const HANDLED = [
  "type", "show_ignored", "header", "header.show", "header.title",
  "header.show_states", "header.colorize_states", "graph_span", "span",
  "span.start", "span.end", "span.offset", "update_interval", "grid_options",
  "grid_options.*", "card_mod", "card_mod.*",
  "apex_config", "apex_config.chart", "apex_config.chart.height",
  "apex_config.chart.toolbar", "apex_config.chart.toolbar.*",
  "apex_config.legend", "apex_config.legend.show",
  "apex_config.xaxis", "apex_config.xaxis.labels", "apex_config.xaxis.labels.format",
  "yaxis", "yaxis[].id", "yaxis[].min", "yaxis[].max", "yaxis[].decimals",
  "yaxis[].opposite", "yaxis[].apex_config", "yaxis[].apex_config.title",
  "yaxis[].apex_config.title.text",
  "series", "all_series_config",
  ...["entity", "name", "type", "color", "stroke_width", "opacity", "curve",
    "group_by", "group_by.duration", "group_by.func", "group_by.fill",
    "statistics", "statistics.type", "statistics.period", "statistics.align",
    "transform", "unit", "float_precision", "yaxis_id", "show", "show.in_header", "show.in_chart", "ignore_brief",
    "start_settle", "show.datalabels", "data_generator",
    "show.legend_value", "show.extremas", "show.header_color_threshold", "fill_raw",
    "color_threshold", "color_threshold[].value", "color_threshold[].color",
  ].flatMap((k) => [`series[].${k}`, `all_series_config.${k}`]),
  "chart_type", "stacked", "apex_config.chart.type", "apex_config.chart.stackType", "apex_config.colors",
  "apex_config.fill", "apex_config.fill.type", "apex_config.fill.gradient",
  "apex_config.fill.gradient.opacityFrom", "apex_config.fill.gradient.opacityTo",
  "apex_config.fill.gradient.shadeIntensity", "apex_config.fill.gradient.stops",
  "yaxis[].apex_config.title.style", "yaxis[].apex_config.title.style.color",
  "apex_config.dataLabels", "apex_config.dataLabels.enabled", "apex_config.dataLabels.enabledOnSeries",
  "apex_config.dataLabels.offsetY", "apex_config.dataLabels.style", "apex_config.dataLabels.style.fontSize",
  "apex_config.dataLabels.background", "apex_config.dataLabels.background.enabled",
  "apex_config.stroke", "apex_config.stroke.width", "apex_config.stroke.curve", "apex_config.stroke.show",
  "apex_config.stroke.dashArray",
  "apex_config.plotOptions", "apex_config.plotOptions.bar",
  "apex_config.plotOptions.bar.columnWidth", "apex_config.plotOptions.bar.borderRadius",
  "apex_config.xaxis.type", "apex_config.xaxis.labels.show",
  "apex_config.xaxis.labels.datetimeFormatter", "apex_config.xaxis.labels.datetimeFormatter.day",
  "apex_config.tooltip", "apex_config.tooltip.x", "apex_config.tooltip.x.format",
  "apex_config.annotations", "apex_config.annotations.yaxis",
  ...["y", "borderColor", "strokeDashArray", "label", "label.text", "label.borderColor",
    "label.style", "label.style.*"].map((k) => `apex_config.annotations.yaxis[].${k}`),
  ...["", ".min", ".max", ".decimalsInFloat", ".forceNiceScale", ".opposite", ".title", ".title.text",
    ".title.style", ".title.style.color"]
    .flatMap((k) => [`apex_config.yaxis${k}`, `apex_config.yaxis[]${k}`]),
];

function ignoredKeys(config) {
  const handled = new Set(HANDLED);
  const out = new Set();
  const walk = (o, path) => {
    if (o === null || typeof o !== "object") return;
    if (Array.isArray(o)) { o.forEach((v) => walk(v, `${path}[]`)); return; }
    for (const [k, v] of Object.entries(o)) {
      const p = path ? `${path}.${k}` : k;
      if (handled.has(p) || (path && handled.has(`${path}.*`))) {
        if (!(path && handled.has(`${path}.*`))) walk(v, p);
      } else out.add(p);
    }
  };
  walk(config, "");
  return [...out];
}

// apexcharts' date format tokens (the common ones).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function formatTime(ms, fmt) {
  const d = new Date(ms), z = (n) => String(n).padStart(2, "0");
  const tok = {
    yyyy: () => d.getFullYear(), yy: () => z(d.getFullYear() % 100),
    MMM: () => MONTHS[d.getMonth()], MM: () => z(d.getMonth() + 1),
    ddd: () => DAYS[d.getDay()], dd: () => z(d.getDate()), d: () => d.getDate(),
    HH: () => z(d.getHours()), H: () => d.getHours(), mm: () => z(d.getMinutes()),
  };
  return fmt.replace(/yyyy|yy|MMM|MM|ddd|dd|d|HH|H|mm/g, (t) => tok[t]());
}

function defaultTimeFormat(spanMs) {
  return spanMs <= 2 * 86400e3 ? "HH:mm" : "dd MMM";
}

// apexcharts-card's number style: up to `precision` decimals, no trailing
// zeros, thousands grouped ("86", "-2,982.3").
// `fixed` keeps the trailing zeros ("3.80"), as an axis with `decimals` shows.
function formatNumber(v, precision, fixed = false) {
  let [int, frac = ""] = Math.abs(Number(v)).toFixed(precision).split(".");
  if (!fixed) frac = frac.replace(/0+$/, "");
  int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const neg = Number(v) < 0 && (Number(int.replace(/,/g, "")) || Number(frac));
  return `${neg ? "-" : ""}${int}${frac ? "." + frac : ""}`;
}

// A currency symbol as a unit goes before the number, with its decimals
// kept: "£4.60", "-£2.10".
function isCurrency(unit) {
  return typeof unit === "string" && /^\p{Sc}$/u.test(unit.trim());
}
function formatMoney(v, unit, precision) {
  const n = formatNumber(v, precision, true);
  return n.startsWith("-") ? `-${unit.trim()}${n.slice(1)}` : unit.trim() + n;
}

// A series with one point a month (monthly statistics, or 1month buckets or
// a data_generator's points on the 1st of each month): its tooltip names the
// month, not a day in it.
function isMonthly(s, points) {
  const g = s.group_by || {};
  const grouped = !!g.duration && !!g.func && g.func !== "raw";
  if (s.statistics && !s.data_generator) return s.statistics.period === "month";
  if (grouped ? !/^1\s*mo(nths?)?$/i.test(String(g.duration).trim()) : !s.data_generator || points.length < 2) return false;
  return points.every((p) => p[0] === startOf(p[0], "month"));
}

// apexcharts' columnWidth is the share of a time step its columns fill.
// Columns side by side divide it; stacked ones stand on each other, one
// stack for each axis. More than all of it would run into the next step.
function barWidth(columnWidth, axes, stacked) {
  const side = stacked ? new Set(axes).size : axes.length;
  return `${Math.min(parseFloat(columnWidth), 100) / Math.max(side, 1)}%`;
}

// The highest and lowest points of a line, for show.extremas (true, "min"
// or "max"): [[t, v, index], ...], the highest first.
function extremaPoints(points, which) {
  let hi = -1, lo = -1;
  points.forEach((p, k) => {
    if (!Number.isFinite(p[1])) return;
    if (hi < 0 || p[1] > points[hi][1]) hi = k;
    if (lo < 0 || p[1] < points[lo][1]) lo = k;
  });
  const out = [];
  if (which !== "min" && hi >= 0) out.push(hi);
  if (which !== "max" && lo >= 0 && !out.includes(lo)) out.push(lo);
  return out.map((k) => [points[k][0], points[k][1], k]);
}

// Where a stacked value is drawn, by ECharts' rule: on the nearest stacked
// value of its own sign below it (a 0 goes on either). data: the series'
// points on shared timestamps; axis: each series' axis; on: false for a
// hidden series.
function stackedTop(data, axis, on, k, i) {
  const tops = [];
  for (let n = 0; n <= k; n++) {
    const v = data[n][i][1];
    tops[n] = v;
    if (axis[n] !== axis[k] || !on[n]) continue;
    for (let j = n - 1; j >= 0; j--) {
      if (!on[j] || axis[j] !== axis[k]) continue;
      if ((v >= 0 && tops[j] > 0) || (v <= 0 && tops[j] < 0)) { tops[n] = v + tops[j]; break; }
    }
  }
  return tops[k];
}

// apexcharts' color_threshold: each value takes the colour of the highest
// threshold at or below it (the lowest threshold's colour below them all).
function thresholdColor(thresholds, v) {
  const t = [...thresholds].sort((a, b) => a.value - b.value);
  let c = t[0].color;
  for (const x of t) if (v >= x.value) c = x.color;
  return c;
}

function thresholdPieces(thresholds) {
  const t = [...thresholds].sort((a, b) => a.value - b.value);
  return t.map((x, i) => {
    const piece = { color: x.color };
    if (i > 0) piece.gte = x.value;
    if (i < t.length - 1) piece.lt = t[i + 1].value;
    return piece;
  });
}

// One entry per y axis: the card's yaxis list merged with apex_config.yaxis
// (an object applies to every axis, a list goes by position).
function axisConfigs(config) {
  const apex = config.apex_config && config.apex_config.yaxis;
  let list = config.yaxis && config.yaxis.length ? config.yaxis
    : Array.isArray(apex) && apex.length ? apex.map(() => ({})) : [{}];
  return list.map((y, k) => {
    const a = (Array.isArray(apex) ? apex[k] : apex) || {};
    const pick = (...v) => v.find((x) => x !== undefined);
    return {
      id: y.id,
      min: pick(y.min, a.min), max: pick(y.max, a.max),
      decimals: pick(y.decimals, a.decimalsInFloat),
      opposite: pick(y.opposite, a.opposite) || false,
      title: pick(y.apex_config && y.apex_config.title && y.apex_config.title.text,
        a.title && a.title.text),
      titleColor: pick(y.apex_config && y.apex_config.title && y.apex_config.title.style
        && y.apex_config.title.style.color, a.title && a.title.style && a.title.style.color),
    };
  });
}

// Stacked series need one value per x: put every series on the union of
// their timestamps. Between its own points a series holds its last value;
// before its first point, and where it is unavailable, it counts as 0.
function alignForStack(seriesData) {
  const ts = [...new Set(seriesData.flatMap((d) => d.map((p) => p[0])))].sort((a, b) => a - b);
  return seriesData.map((d) => {
    const m = new Map(d.map((p) => [p[0], p[1]]));
    let last = 0;
    return ts.map((t) => {
      if (m.has(t)) last = m.get(t) === null ? 0 : m.get(t);
      return [t, last];
    });
  });
}

// An apexcharts dash setting (stroke.dashArray, strokeDashArray) as an
// ECharts line type: a number draws dashes and gaps of that length, a list
// or a string such as "8 3 2 3" is the pattern, and 0 is solid. null when
// nothing usable is set.
function dashPattern(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = (Array.isArray(v) ? v : typeof v === "string" ? v.trim().split(/[\s,]+/) : [v]).map(Number);
  if (!n.length || n.some((x) => !Number.isFinite(x) || x < 0)) return null;
  if (n.every((x) => x === 0)) return "solid";
  return n.length === 1 ? [n[0], n[0]] : n;
}

// apex_config.stroke.dashArray for the k-th series drawn: one setting for
// every series, or a list by series.
function seriesDash(dashArray, k) {
  return dashPattern(Array.isArray(dashArray) ? dashArray[k] : dashArray) || "solid";
}

// Each y axis's data range, [lo, hi], or null for an axis with no data.
// series: [{ axis, data: [[t, v], ...] }]. Stacked series (on the shared
// timestamps alignForStack gives) add up per x, negatives and positives
// apart, as ECharts stacks them.
function axisExtents(series, count, stacked) {
  const ext = Array.from({ length: count }, () => null);
  const add = (a, v) => {
    if (!ext[a]) ext[a] = [v, v];
    else { ext[a][0] = Math.min(ext[a][0], v); ext[a][1] = Math.max(ext[a][1], v); }
  };
  if (!stacked) {
    for (const s of series) for (const p of s.data) if (Number.isFinite(p[1])) add(s.axis, p[1]);
    return ext;
  }
  for (let a = 0; a < count; a++) {
    const on = series.filter((s) => s.axis === a);
    const len = Math.max(0, ...on.map((s) => s.data.length));
    for (let i = 0; i < len; i++) {
      let pos = 0, neg = 0, any = false, hasPos = false, hasNeg = false;
      for (const s of on) {
        const v = s.data[i] && s.data[i][1];
        if (!Number.isFinite(v)) continue;
        any = true;
        if (v > 0) { pos += v; hasPos = true; } else if (v < 0) { neg += v; hasNeg = true; }
      }
      if (hasPos) add(a, pos);
      if (hasNeg) add(a, neg);
      if (any && !hasPos && !hasNeg) add(a, 0);
    }
  }
  return ext;
}

// Axis steps: 1, 2, 2.5 and 5 times a power of ten, with no more places
// than the axis's decimals.
const NICE = [1, 2, 2.5, 5];
const round12 = (x) => Number(x.toPrecision(12));
function stepFits(step, decimals) {
  if (decimals === undefined) return true;
  const f = step * Math.pow(10, decimals);
  return f >= 1 - 1e-9 && Math.abs(f - Math.round(f)) < 1e-6;
}
function isNice(step, decimals) {
  const m = round12(step / Math.pow(10, Math.floor(Math.log10(step))));
  return NICE.includes(m) && stepFits(step, decimals);
}
function niceCeil(x, decimals) {
  for (let e = Math.floor(Math.log10(x)); ; e++) {
    for (const m of NICE) {
      const s = round12(m * Math.pow(10, e));
      if (s >= x * (1 - 1e-9) && stepFits(s, decimals)) return s;
    }
  }
}

// An axis in the zero-aligned group: n intervals below zero and p above.
// Its step comes from a hard limit when it has one (min below zero, or max
// above), or is the roundest that holds its range. null when it can't.
function fitZero(a, [L, H], n, p) {
  const hardLo = a.min !== undefined && a.min < 0, hardHi = a.max !== undefined && a.max > 0;
  const step = hardLo ? -a.min / n : hardHi ? a.max / p : niceCeil(Math.max(-L / n, H / p), a.decimals);
  if (n * step < -L * (1 - 1e-9) || p * step < H * (1 - 1e-9)
    || (hardLo && hardHi && Math.abs(p * step - a.max) > 1e-9 * a.max)) return null;
  return { start: -n * step, step, hard: hardLo || hardHi };
}

// Any other axis, over T intervals: from its min to its max when both are
// set, otherwise from a set limit or a whole number of steps, with the
// roundest step that holds its range.
function fitSpan(a, [L, H], T) {
  if (a.min !== undefined && a.max !== undefined) return { start: a.min, step: (a.max - a.min) / T, hard: true };
  if (a.min !== undefined) return { start: a.min, step: niceCeil((H - L) / T, a.decimals) };
  if (a.max !== undefined) {
    const step = niceCeil((H - L) / T, a.decimals);
    return { start: a.max - T * step, step };
  }
  for (let step = niceCeil((H - L) / T, a.decimals); ; step = niceCeil(step * 1.0001, a.decimals)) {
    const start = Math.floor(L / step + 1e-9) * step;
    if (start + T * step >= H - 1e-9 * Math.abs(H)) return { start, step };
  }
}

// The y axes' gridlines, shared, when ECharts' own alignTicks would not do:
// - zero at the same height on every axis that has it in range, when one
//   of them goes below zero (a battery's charge and discharge in W next to
//   its charge in %). The first axis has to be one of them.
// - a second axis set to a min and a max (0-100 %): alignTicks splits that
//   into as many parts as the first axis has, so 14.29, 28.57, ...
// axes: [{ lo, hi, min, max, decimals }]: the data range (soft limits
// included; null with no data) and the hard limits (numbers, or undefined).
// Every axis gets T intervals (3 to 8), the zero-aligned ones n below zero
// and p above, each axis its own step, chosen to leave the least height
// unused and the steps round. Returns per axis { min, max, interval }, or
// null for an axis with no range (no data, or one flat value: ECharts
// places it); null when ECharts' alignTicks is left to do it. An axis set
// to start at 0 may be extended below it: the card leaves that part
// unlabelled.
function alignAxes(axes) {
  const range = axes.map((a) => {
    const L = a.min !== undefined ? a.min : a.lo, H = a.max !== undefined ? a.max : a.hi;
    return Number.isFinite(L) && Number.isFinite(H) && L < H ? [L, H] : null;
  });
  const zeroIn = range.map((r) => !!r && r[0] <= 0 && r[1] >= 0);
  const zero = zeroIn[0] && zeroIn.filter(Boolean).length >= 2
    && range.some((r, k) => zeroIn[k] && r[0] < 0 && r[1] > 0);
  const fixed = axes.some((a, k) => k > 0 && range[k] && a.min !== undefined && a.max !== undefined);
  if (!range[0] || range.filter(Boolean).length < 2 || !(zero || fixed)) return null;
  let best = null;
  for (let T = 3; T <= 8; T++) {
    for (let n = zero ? 1 : 0; n < (zero ? T : 1); n++) {
      const p = T - n;
      let cost = 0.05 * Math.abs(T - 5);   // about five intervals, as ECharts picks
      const fits = axes.map((a, k) => {
        if (!range[k] || cost === Infinity) return null;
        const f = zero && zeroIn[k] ? fitZero(a, range[k], n, p) : fitSpan(a, range[k], T);
        if (!f) { cost = Infinity; return null; }
        if (f.hard && !isNice(f.step, a.decimals)) cost += 1;
        // The height each axis leaves unused; the first axis's counts twice
        // (it draws the gridlines, and an axis set to 0-100 can give way).
        cost += (k === 0 ? 2 : 1) * (T * f.step) / (range[k][1] - range[k][0]);
        return { min: round12(f.start), max: round12(f.start + T * f.step), interval: f.hard ? f.step : round12(f.step) };
      });
      if (cost < (best ? best.cost : Infinity)) best = { cost, fits };
    }
  }
  return best ? best.fits : null;
}

// Which series get data labels, and what they show. As in apexcharts-card:
// each series' show.datalabels (true, or "total" for its stack's total),
// overridden by apex_config.dataLabels.enabled and .enabledOnSeries
// (indexes of the series drawn). enabled: true with no series chosen
// labels them all. flags: show.datalabels of each series drawn. Returns
// per series: null, "value" or "total".
function labelModes(flags, dl) {
  dl = dl || {};
  const any = flags.some(Boolean);
  if (!(dl.enabled !== undefined ? dl.enabled : any)) return flags.map(() => null);
  const list = Array.isArray(dl.enabledOnSeries) && dl.enabledOnSeries.length ? dl.enabledOnSeries : null;
  return flags.map((f, k) => (list ? list.includes(k) : !any || f)
    ? (f === "total" ? "total" : "value") : null);
}

// apex_config.chart.stackType "100%": each stacked value as its share of
// the stack at that x (the sum of the values' sizes), on each axis with two
// or more series shown. data: the series' points on shared timestamps
// (alignForStack); axis: each series' axis; on: false for a series the
// legend hides, which counts in no total. Returns the data, and the set of
// axes drawn in percent.
function percentStack(data, axis, on) {
  const count = new Map();
  axis.forEach((a, k) => { if (on[k]) count.set(a, (count.get(a) || 0) + 1); });
  const axes = new Set([...count].filter(([, n]) => n >= 2).map(([a]) => a));
  const totals = new Map([...axes].map((a) => [a, (data[0] || []).map((p, i) =>
    data.reduce((t, d, k) => t + (on[k] && axis[k] === a && Number.isFinite(d[i][1]) ? Math.abs(d[i][1]) : 0), 0))]));
  return {
    data: data.map((d, k) => !axes.has(axis[k]) ? d : d.map((p, i) => {
      const t = totals.get(axis[k])[i];
      return [p[0], t && Number.isFinite(p[1]) ? round12((p[1] / t) * 100) : 0];
    })),
    axes,
  };
}

// A colour with an alpha, for gradient fills: #rgb, #rrggbb, rgb() or rgba().
// Anything else (a colour name) comes back unchanged.
function withAlpha(color, a) {
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color);
  let rgb;
  if (m) {
    const h = m[1].length === 3 ? m[1].replace(/./g, "$&$&") : m[1];
    rgb = [0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16));
  } else if ((m = /^rgba?\(([^)]+)\)$/i.exec(color))) {
    rgb = m[1].split(/[ ,/]+/).slice(0, 3).map(Number);
  } else return color;
  return `rgba(${rgb.join(", ")}, ${a})`;
}

// apex_config.fill type gradient: a vertical fade from opacityFrom (top) to
// opacityTo (bottom), as ECharts draws it. shadeIntensity and stops are not
// used. Returns null without a gradient fill.
function gradientFill(fill, color) {
  if (!fill || fill.type !== "gradient") return null;
  const g = fill.gradient || {};
  const from = g.opacityFrom !== undefined ? g.opacityFrom : 1;
  const to = g.opacityTo !== undefined ? g.opacityTo : 1;
  return { type: "linear", x: 0, y: 0, x2: 0, y2: 1,
    colorStops: [{ offset: 0, color: withAlpha(color, from) }, { offset: 1, color: withAlpha(color, to) }] };
}

// Text for the HTML tooltip.
function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

// Legend and tooltip entries are keyed by name, so give repeats a suffix.
function uniqueNames(names) {
  const seen = new Map();
  return names.map((n) => {
    const k = (seen.get(n) || 0) + 1;
    seen.set(n, k);
    return k === 1 ? n : `${n} (${k})`;
  });
}

// apexcharts-card's default series colours (the first is the theme accent).
const DEFAULT_COLORS = ["var(--accent-color)", "#3498db", "#e74c3c", "#9b59b6", "#f1c40f", "#2ecc71",
  "#1abc9c", "#34495e", "#e67e22", "#7f8c8d", "#27ae60", "#2980b9", "#8e44ad"];

function lastValue(points) {
  for (let i = (points || []).length - 1; i >= 0; i--) if (points[i][1] !== null) return points[i][1];
  return null;
}

// chart_type: what the card draws. A type it does not know draws as lines.
const CHART_TYPES = ["line", "pie", "donut"];
function chartType(config) {
  const t = config.chart_type || "line";
  return CHART_TYPES.includes(t) ? t : "line";
}

// A slice's size. A pie can't draw a negative share, and a zero or
// unavailable value is no slice: those get size 0 (they stay in the legend,
// with their value).
function pieSize(v) {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

const HELPERS = {
  parseDuration, startOf, addUnit, chartWindow, groupBy, settleStart, dropBrief, historyPoints,
  mergeTail, toNumber, statisticsPoints, makeTransform, makeGenerator, generatedPoints, withSeries, mergeSeries, ignoredKeys, formatTime,
  defaultTimeFormat, formatNumber, lastValue, thresholdColor, thresholdPieces,
  axisConfigs, alignForStack, escapeHtml, uniqueNames, chartType, pieSize, withAlpha, gradientFill,
  dashPattern, seriesDash, axisExtents, alignAxes, labelModes, percentStack,
  addDuration, bucketStep, isCurrency, formatMoney, isMonthly, barWidth, extremaPoints, stackedTop,
};

// ---------------------------------------------------------------- the card

if (typeof customElements === "undefined") {
  globalThis.__plotkit = HELPERS;   // tests (no DOM)
} else {
  let echartsPromise = null;
  const loadEcharts = () =>
    (echartsPromise ||= import(new URL("./echarts.esm.min.js", import.meta.url).href));
  // A refresh fetches the history from this long before the last fetch, for
  // states the recorder had not yet written then (see mergeTail).
  const TAIL_MARGIN_MS = 120e3;
  // and the whole window again this often, in case anything was missed.
  const FULL_EVERY_MS = 6 * 3600e3;
  // The plot keeps at least this height however long the legend; each y axis
  // after the first on a side takes this much more width.
  const MIN_PLOT_PX = 160;
  const AXIS_W = 56;
  // A legend row: 12 px text and the 14 px itemGap, which ECharts also puts
  // between rows.
  const LEGEND_ROW = 26;
  // ECharts' default font, by its own rule.
  const FONT = `12px ${/^Win/.test(navigator.platform) ? "Microsoft YaHei" : "sans-serif"}`;
  let measure = null;
  const textWidth = (label) => {
    measure ||= document.createElement("canvas").getContext("2d");
    measure.font = FONT;
    return measure.measureText(label).width;
  };

  class PlotkitCard extends HTMLElement {
    setConfig(config) {
      config = withSeries(config);
      if (!Array.isArray(config.series) || !config.series.length)
        throw new Error("plotkit: series is required");
      this._config = config;
      this._series = config.series.map((s) => mergeSeries(config.all_series_config, s));
      this._series.forEach((s) => {
        s._tf = makeTransform(s.transform);
        try { s._dg = makeGenerator(s.data_generator); } catch (e) {
          throw new Error(`plotkit: ${s.name || s.entity}: data_generator: ${e.message}`);
        }
      });
      // A series without float_precision shows its values with its y axis's
      // decimals, so the legend, header and tooltip agree with the axis.
      const ycfg = axisConfigs(config);
      this._series.forEach((s) => {
        const y = ycfg[Math.max(ycfg.findIndex((a) => s.yaxis_id && a.id === s.yaxis_id), 0)];
        s._precision = s.float_precision !== undefined ? s.float_precision
          : y && y.decimals !== undefined ? y.decimals : undefined;
      });
      this._ignored = ignoredKeys(config);
      this._kind = chartType(config);
      if (config.chart_type && config.chart_type !== this._kind) this._ignored.push(`chart_type: ${config.chart_type}`);
      const fill = config.apex_config && config.apex_config.fill;
      if (fill && fill.type && !["gradient", "solid"].includes(fill.type)) this._ignored.push(`apex_config.fill.type: ${fill.type}`);
      this._data = this._raw = this._window = this._fetchedTo = null;
      this._seen = [];
      this._gen = (this._gen || 0) + 1;   // a fetch started before this is discarded
      this._build();
      if (this.isConnected) this._startTimer();
      if (this._hass) this._refresh();
    }

    set hass(hass) {
      const first = !this._hass;
      this._hass = hass;
      if (first) { if (this.isConnected) this._refresh(); }
      else this._live();
      // Before the first fetch the header shows the live states; after it,
      // each draw renders it with the legend. Not while it can't be seen.
      if (!this._data && !this._idle()) this._renderHeader();
      // A theme change (light/dark) changes the CSS colours the chart was
      // drawn with. Home Assistant applies the theme after updating hass, so
      // redraw a moment later.
      if (!first && this._chart && (hass.themes !== this._themes || hass.selectedTheme !== this._selTheme)) {
        clearTimeout(this._themeSoon);
        this._themeSoon = setTimeout(() => this._draw(), 300);
      }
      this._themes = hass.themes;
      this._selTheme = hass.selectedTheme;
    }

    _startTimer() {
      clearInterval(this._timer);
      const every = parseDuration(this._config && this._config.update_interval);
      this._timer = setInterval(() => this._refresh(), every > 0 ? Math.max(every, 10e3) : 300e3);
    }

    connectedCallback() {
      this._startTimer();
      // A size change resizes the chart even while it counts as unseen: a
      // card moved between columns gets its ResizeObserver callback before
      // its IntersectionObserver one, and a skipped resize could leave the
      // chart at the width it was first drawn at.
      // The layout (legend rows, the donut's centre) is worked out for the
      // width it is drawn at, so a chart resized unseen is drawn again as
      // soon as it is seen, not when its next fetch comes back.
      this._ro = new ResizeObserver(() => {
        if (!this._chart || !this._plot.clientWidth) return;
        this._chart.resize();
        if (this._idle()) this._stale = true;
        else this._draw();
      });
      if (this._plot) this._ro.observe(this._plot);
      // Nothing is fetched, followed or drawn while the chart can't be seen:
      // the page is hidden (another browser tab, the phone app in the
      // background) or the chart is off screen (further down a long view,
      // a closed popup or tab). It starts as off screen until the
      // IntersectionObserver says otherwise, so a chart further down does
      // not fetch on page load. Coming into view (a screen ahead, by the
      // margin), one refresh catches up.
      this._onVisible ||= () => {
        if (this._idle()) return;
        if (this._stale) this._draw();
        this._refresh();
      };
      document.addEventListener("visibilitychange", this._onVisible);
      // A tooltip opened by touch has no pointer leaving the chart to close
      // it: a touch anywhere else does.
      this._onPointer ||= (ev) => {
        if (this._tip && !ev.composedPath().includes(this._plot)) this._hideTip();
      };
      document.addEventListener("pointerdown", this._onPointer, true);
      if (typeof IntersectionObserver === "undefined") this._onScreen = true;
      else {
        this._io ||= new IntersectionObserver((entries) => {
          const was = this._onScreen;
          this._onScreen = entries[entries.length - 1].isIntersecting;
          if (this._onScreen && !was) this._onVisible();
        }, { rootMargin: "100% 0px" });
        if (this._plot) this._io.observe(this._plot);
      }
      if (this._hass) this._refresh();
    }

    disconnectedCallback() {
      clearInterval(this._timer);
      clearTimeout(this._drawSoon);
      clearTimeout(this._themeSoon);
      document.removeEventListener("visibilitychange", this._onVisible);
      document.removeEventListener("pointerdown", this._onPointer, true);
      if (this._io) this._io.disconnect();
      this._onScreen = false;
      this._drawSoon = null;
      if (this._ro) this._ro.disconnect();
      this._disposeChart();
    }

    _disposeChart() {
      if (this._chart) this._chart.dispose();
      this._chart = this._tip = this._slice = null;
    }

    _hideTip() {
      this._tip = this._slice = null;
      if (!this._chart) return;
      this._chart.dispatchAction({ type: "updateAxisPointer", currTrigger: "leave" });
      this._chart.dispatchAction({ type: "hideTip" });
    }

    // Replacing the option closes an open tooltip, and a live chart does it
    // every few seconds: put it back where the pointer is. A pie's goes by
    // its slice: with no axes, ECharts closes one shown by position.
    _setOption(option) {
      this._chart.setOption(option, { notMerge: true });
      if (!this._tip) return;
      if (this._kind === "line") this._chart.dispatchAction({ type: "showTip", x: this._tip[0], y: this._tip[1] });
      else if (this._slice !== null) this._chart.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: this._slice });
    }

    static getStubConfig(hass) {
      const entity = Object.keys((hass && hass.states) || {}).find((id) =>
        id.startsWith("sensor.") && Number.isFinite(parseFloat(hass.states[id].state))) || "sensor.example";
      return {
        type: "custom:plotkit-card",
        header: { show: true, title: "Last 24 hours", show_states: true },
        graph_span: "24h",
        series: [{ entity, group_by: { duration: "10min", func: "avg" } }],
      };
    }

    getCardSize() {
      return Math.ceil(this._height() / 50) + 1;
    }

    // Sections views: the full width of a section by default, half at the
    // least. Its height follows the chart (apex_config.chart.height) unless
    // the card is given rows (grid_options.rows, the resize handle), when
    // the chart fills them.
    getGridOptions() {
      return { columns: 12, min_columns: 6, min_rows: 4 };
    }

    _fixedHeight() {
      const g = this._config && this._config.grid_options;
      return !!g && typeof g.rows === "number" && g.rows > 0;
    }

    _height() {
      const c = this._config && this._config.apex_config && this._config.apex_config.chart;
      return (c && parseFloat(c.height)) || 280;
    }

    _build() {
      const header = this._config.header || {};
      const fixed = this._fixedHeight();
      this.style.display = fixed ? "block" : "";
      this.style.height = fixed ? "100%" : "";
      this.innerHTML = `
        <ha-card${fixed ? ' class="pk-fill"' : ""}>
          <style>
            .pk-head { padding: 12px 16px 0; }
            .pk-title { font-size: 16px; font-weight: 500; color: var(--primary-text-color); }
            .pk-states { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 4px; }
            .pk-state b { font-size: 22px; font-weight: 500; }
            .pk-state b small { font-size: 13px; font-weight: 400; margin-left: 1px; }
            .pk-state span { font-size: 12px; color: var(--secondary-text-color); display: block; }
            .pk-plot { width: 100%; }
            .pk-fill { height: 100%; box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden; }
            .pk-fill .pk-plot { flex: 1 1 0; min-height: 0; }
            .pk-foot { padding: 0 16px 8px; font-size: 11px; color: var(--secondary-text-color); }
            .pk-err { padding: 8px 16px; color: var(--error-color, #db4437); font-size: 13px; }
          </style>
          <div class="pk-head" ${header.show === true ? "" : "hidden"}>
            <div class="pk-title"></div>
            <div class="pk-states"></div>
          </div>
          <div class="pk-plot"${fixed ? "" : ` style="height:${this._height()}px"`}></div>
          <div class="pk-err" hidden></div>
          <div class="pk-foot"></div>
        </ha-card>`;
      this.querySelector(".pk-title").textContent = header.title || "";
      this._plot = this.querySelector(".pk-plot");
      this._foot = this.querySelector(".pk-foot");
      this._err = this.querySelector(".pk-err");
      const showIgnored = this._config.show_ignored !== false && this._ignored.length > 0;
      this._foot.hidden = !showIgnored;
      this._foot.textContent = showIgnored ? `Plotkit ${VERSION} · not drawn: ${this._ignored.join(", ")}` : "";
      this._disposeChart();
      if (this._ro) this._ro.observe(this._plot);
      if (this._io) { this._io.disconnect(); this._io.observe(this._plot); }
    }

    _idle() {
      return document.hidden || !this._onScreen;
    }

    // A state (string from history, number from statistics) as plotted:
    // transform gets it unconverted, as in apexcharts-card.
    _value(s, raw) {
      if (!s._tf) return toNumber(raw);
      return toNumber(s._tf(raw, this._hass, this._hass && this._hass.states[s.entity]));
    }

    _name(s) {
      const st = this._hass && this._hass.states[s.entity];
      return s.name || (st && st.attributes.friendly_name) || s.entity;
    }

    _color(i) {
      const s = this._series[i], apex = this._config.apex_config || {};
      let c = s.color || (apex.colors && apex.colors[i % apex.colors.length]) ||
        DEFAULT_COLORS[i % DEFAULT_COLORS.length];
      const m = /^var\((--[^),]+)\)$/.exec(c);
      if (m) c = getComputedStyle(this).getPropertyValue(m[1]).trim() || "#ff9800";
      return c;
    }

    _unit(s) {
      if (s.unit !== undefined) return s.unit;
      const st = this._hass && this._hass.states[s.entity];
      return (st && st.attributes.unit_of_measurement) || "";
    }

    // Decimal places: 1 unless set, 2 for money.
    _places(s) {
      return s._precision !== undefined ? s._precision : isCurrency(this._unit(s)) ? 2 : 1;
    }

    _num(s, v) {
      if (v === null || v === undefined) return "–";
      return formatNumber(v, this._places(s), isCurrency(this._unit(s)));
    }

    _fmt(s, v) {
      if (v === null || v === undefined) return "–";
      const unit = this._unit(s);
      return isCurrency(unit) ? formatMoney(v, unit, this._places(s)) : `${this._num(s, v)} ${unit}`.trim();
    }

    // What apexcharts-card shows for a series: the last plotted value (after
    // group_by), or the live state with show.in_header: raw.
    _current(i) {
      const s = this._series[i];
      if ((s.show && s.show.in_header === "raw") || !this._data) {
        const st = this._hass && this._hass.states[s.entity];
        return st ? this._value(s, st.state) : null;
      }
      return lastValue(this._data[i]);
    }

    _renderHeader() {
      const header = (this._config && this._config.header) || {};
      const box = this.querySelector(".pk-states");
      if (!box || !this._hass || !header.show_states) return;
      box.innerHTML = "";
      this._series.forEach((s, i) => {
        if (s.show && s.show.in_header === false) return;
        const v = this._current(i);
        const el = document.createElement("div");
        el.className = "pk-state";
        const b = document.createElement("b");
        const money = isCurrency(this._unit(s));
        b.textContent = money ? this._fmt(s, v) : this._num(s, v);
        if (v !== null && !money) {
          const u = document.createElement("small");
          u.textContent = this._unit(s);
          b.append(u);
        }
        if (s.show && s.show.header_color_threshold && s.color_threshold && v !== null)
          b.style.color = thresholdColor(s.color_threshold, v);
        else if (header.colorize_states) b.style.color = this._color(i);
        const n = document.createElement("span");
        n.textContent = this._name(s);
        el.append(b, n);
        box.append(el);
      });
    }

    _group(i, now) {
      const s = this._series[i];
      let pts = this._raw[i];
      if (s._dg) {
        // Generated points can lie ahead of now (a forecast): group them all.
        const g = s.group_by || {};
        if (!g.duration || !g.func || g.func === "raw") return pts;
        return groupBy(pts, this._window.start, this._window.end, Infinity,
          bucketStep(this._config, g.duration, this._window.at), g.func, g.fill || "last", 0);
      }
      if (!s.statistics && s.ignore_brief) pts = dropBrief(pts, parseDuration(s.ignore_brief));
      if (s.statistics) return pts;
      const g = s.group_by || {};
      const settle = s.start_settle !== undefined ? parseDuration(s.start_settle) : START_SETTLE_MS;
      if (!g.duration || !g.func || g.func === "raw") return settleStart(pts, this._window.start, settle);
      return groupBy(pts, this._window.start, this._window.end, now,
        bucketStep(this._config, g.duration, this._window.at), g.func, g.fill || "last", settle);
    }

    // A state change between refreshes: add it to the raw points and regroup,
    // as apexcharts-card does, so the chart and header follow live.
    _live() {
      if (!this._raw || !this._window || !this._data || this._idle()) return;
      const now = Date.now();
      const sp = this._config.span || {};
      if (!sp.start && !sp.end) {
        // a rolling window ("the last 24h") moves with now
        const w = chartWindow(this._config, now);
        if (w.end >= now) this._window = w;
      }
      // A rolling window ends at now: still open. A fixed window that has
      // ended: the next refresh moves it.
      if (now > this._window.end) return;
      let changed = false;
      const regen = [];
      this._series.forEach((s, i) => {
        if (s.statistics) return;
        const st = this._hass.states[s.entity];
        if (!st || st.last_updated === this._seen[i]) return;
        this._seen[i] = st.last_updated;
        if (s._dg) { regen.push(i); return; }   // its entity changed: generate again
        const raw = this._raw[i];
        const t = Math.max(Math.min(Date.parse(st.last_updated), now), raw.length ? raw[raw.length - 1][0] : 0);
        raw.push([t, this._value(s, st.state)]);
        this._data[i] = this._group(i, now);
        changed = true;
      });
      if (regen.length) this._regenerate(regen);
      if (!changed) return;
      this._renderHeader();   // the header follows every change
      this._drawLater();
    }

    // The chart moves on by a pixel every span / width: redraw no more
    // often than that, between 2 and 10 s (the legend's values wait too).
    _drawLater() {
      if (this._drawSoon) return;
      const perPixel = (this._window.end - this._window.start) / (this._plot.clientWidth || 400);
      this._drawSoon = setTimeout(() => { this._drawSoon = null; this._draw(); },
        Math.min(Math.max(perPixel, 2000), 10000));
    }

    // Run a series' data_generator over the chart's window.
    async _generate(i, start, end) {
      const s = this._series[i];
      try {
        return generatedPoints(await s._dg(this._hass.states[s.entity], new Date(start), new Date(end),
          this._hass, undefined, {}));
      } catch (e) {
        throw new Error(`${this._name(s)}: data_generator: ${e.message || e}`);
      }
    }

    async _regenerate(list) {
      const gen = this._gen, { start, end } = this._window;
      try {
        const pts = await Promise.all(list.map((i) => this._generate(i, start, end)));
        if (gen !== this._gen || !this._raw) return;
        list.forEach((i, n) => { this._raw[i] = pts[n]; this._data[i] = this._group(i, Date.now()); });
        this._renderHeader();
        this._drawLater();
      } catch (e) {
        this._err.hidden = false;
        this._err.textContent = `plotkit: ${e.message || e}`;
      }
    }

    async _refresh() {
      if (!this._hass || !this._config || this._idle()) return;
      if (this._busy) { this._again = true; return; }
      this._busy = true;
      const gen = this._gen;
      try {
        const now = Date.now();
        const { start, end } = chartWindow(this._config, now);
        const to = Math.min(end, now);
        // After the first fetch, only the history since the last one, while
        // the window stays put or rolls forward. A window that has moved on
        // to a new day gets `since` = its start: nothing old is kept but the
        // state at the start, and the fetched start state replaces that when
        // they differ, so it is a full fetch. Statistics are always fetched
        // whole.
        const prev = this._window;
        const tail = !!(this._raw && prev && this._fetchedTo !== null && start >= prev.start
          && now - this._fullAt < FULL_EVERY_MS);
        const since = tail ? Math.max(start, this._fetchedTo - TAIL_MARGIN_MS) : start;
        const iso = (ms) => new Date(ms).toISOString();
        const plain = this._series.filter((s) => !s.statistics && !s._dg).map((s) => s.entity);
        const hist = plain.length
          ? await this._hass.callWS({
              type: "history/history_during_period",
              start_time: iso(since), end_time: iso(to),
              entity_ids: [...new Set(plain)], minimal_response: true,
              no_attributes: true, significant_changes_only: false,
            })
          : {};
        const stats = {};
        for (const s of this._series.filter((x) => x.statistics && !x._dg)) {
          const period = s.statistics.period || "hour";
          const type = s.statistics.type || "mean";
          const key = `${period}|${type}`;
          if (!stats[key]) stats[key] = { period, type, ids: new Set() };
          stats[key].ids.add(s.entity);
        }
        for (const q of Object.values(stats)) {
          q.result = await this._hass.callWS({
            type: "recorder/statistics_during_period",
            start_time: iso(start), end_time: iso(end),
            statistic_ids: [...q.ids], period: q.period, types: [q.type],
          });
        }
        // data_generator series: no history, their points from the generator
        const generated = {};
        for (const [i, s] of this._series.entries()) if (s._dg) generated[i] = await this._generate(i, start, end);
        if (gen !== this._gen) return;   // the config changed while fetching
        const old = this._raw;
        this._window = { start, end, at: now };
        this._fetchedTo = to;
        if (!tail) this._fullAt = now;
        this._seen = [];
        this._raw = this._series.map((s, i) => {
          if (s._dg) {
            const st = this._hass.states[s.entity];
            this._seen[i] = st && st.last_updated;
            return generated[i];
          }
          if (s.statistics) {
            const q = stats[`${s.statistics.period || "hour"}|${s.statistics.type || "mean"}`];
            return statisticsPoints(q.result[s.entity], q.type, s.statistics.align)
              .map(([t, v]) => [t, v === null ? null : this._value(s, v)]);
          }
          const fresh = historyPoints(hist[s.entity], (raw) => this._value(s, raw));
          const pts = tail ? mergeTail(old[i], fresh, since, start) : fresh;
          const st = this._hass.states[s.entity];
          if (end >= now) {   // the live state belongs only in a window still open (a rolling one ends at now)
            if (st) {
              pts.push([now, this._value(s, st.state)]);
              this._seen[i] = st.last_updated;
            }
          } else if (pts.length) {
            pts.push([end, pts[pts.length - 1][1]]);   // a closed window: hold the last state to its end
          }
          return pts;
        });
        this._data = this._series.map((s, i) => this._group(i, now));
        this._err.hidden = true;
        this._renderHeader();
        await this._draw();
      } catch (e) {
        this._err.hidden = false;
        this._err.textContent = `plotkit: ${e.message || e}`;
        console.error("plotkit", e);
      } finally {
        this._busy = false;
        if (this._again) { this._again = false; this._refresh(); }
      }
    }

    // How many rows the legend wraps to (ECharts doesn't say): each label
    // measured in ECharts' own font, after a 10 px icon and a 5 px gap, 14 px
    // apart, in the width less 5 px a side. 2 px a label to spare.
    _legendRows(labels, width) {
      let rows = 0, x = Infinity;
      for (const label of labels) {
        const w = textWidth(label) + 17;
        if (x + w > width - 10) { rows++; x = 0; }
        x += w + 14;
      }
      return rows;
    }

    // chart_type pie or donut: one slice per series, sized by its current
    // value (as the header shows it). A donut has the total in its middle.
    _pieOption(text, width) {
      const apex = this._config.apex_config || {};
      const css = getComputedStyle(this);
      const card = css.getPropertyValue("--ha-card-background").trim()
        || css.getPropertyValue("--card-background-color").trim() || "#fff";
      const shown = this._series.map((s, i) => i)
        .filter((i) => !(this._series[i].show && this._series[i].show.in_chart === false));
      const names = uniqueNames(shown.map((i) => this._name(this._series[i])));
      const slices = shown.map((i, k) => {
        const v = this._current(i);
        return { i, name: names[k], v, value: pieSize(v) };
      });
      const drawn = slices.reduce((a, x) => a + x.value, 0);
      // the middle shows the real total: negative parts count against it
      const total = slices.reduce((a, x) => a + (Number.isFinite(x.v) ? x.v : 0), 0);
      const byName = Object.fromEntries(slices.map((x) => [x.name, x]));
      const pct = (v) => (drawn ? `${formatNumber((v / drawn) * 100, 0)}%` : "");
      const legendCfg = apex.legend;
      const legend = legendCfg && legendCfg.show !== undefined ? legendCfg.show : true;
      const legendText = (name) => {
        const x = byName[name], s = this._series[x.i];
        return s.show && s.show.legend_value === false ? name : `${name}: ${this._fmt(s, x.v)}`;
      };
      const rows = legend ? this._legendRows(slices.map((x) => legendText(x.name)), width) : 0;
      const height = this._plot.clientHeight || this._height();
      const room = height - rows * LEGEND_ROW - 12;   // above the legend
      const r = Math.max(Math.min(room, width - 32) / 2, 24);
      const cy = 6 + room / 2;
      const donut = this._kind === "donut";
      // The total, if the series share a unit; formatted as the first one.
      const first = slices.length ? this._series[slices[0].i] : null;
      const oneUnit = first && slices.every((x) => this._unit(this._series[x.i]) === this._unit(first));
      const graphic = donut && oneUnit ? [{
        type: "text", left: "center", top: cy - 11, silent: true,
        style: { text: this._fmt(first, slices.some((x) => Number.isFinite(x.v)) ? total : null),
          fill: text, fontSize: 20, fontWeight: 500, align: "center" },
      }] : [];
      // Slice labels: the share (of the slices shown), unless the series'
      // show.datalabels is true (its value) or false (none), as in
      // apexcharts-card; apex_config.dataLabels.enabled: false, none at all.
      const dlOff = apex.dataLabels && apex.dataLabels.enabled === false;
      const share = (p) => `${formatNumber(p.percent, 0)}%`;
      const sliceLabel = (x) => {
        const f = this._series[x.i].show && this._series[x.i].show.datalabels;
        return dlOff || f === false ? { show: false }
          : f === true ? { formatter: () => this._num(this._series[x.i], x.v) } : {};
      };
      this._describe(`${this._kind} chart`, slices.map((x) =>
        `${x.name}: ${this._fmt(this._series[x.i], x.v)}${x.value ? ` (${pct(x.value)})` : ""}`));
      return {
        animation: false,
        textStyle: { color: text },
        legend: { show: legend, bottom: 0, textStyle: { color: text, fontSize: 12 }, icon: "circle",
          itemWidth: 10, itemHeight: 10, itemGap: 14, formatter: legendText },
        tooltip: {
          trigger: "item",
          formatter: (p) => {
            const x = byName[p.name], s = this._series[x.i];
            return `${p.marker}${escapeHtml(p.name)}: <b>${escapeHtml(this._fmt(s, x.v))}</b> (${share(p)})`;
          },
        },
        graphic,
        series: [{
          type: "pie",
          radius: donut ? [r * 0.6, r] : [0, r],
          center: [width / 2, cy],
          startAngle: 90,
          emphasis: { scale: false },
          stillShowZeroSum: false,   // nothing above zero: no slices, not equal ones
          // Percent inside each slice big enough to hold it.
          minShowLabelAngle: 14,
          label: { show: true, position: "inside", color: "#fff", fontSize: 12, fontWeight: 500,
            formatter: share },
          labelLine: { show: false },
          itemStyle: { borderColor: card, borderWidth: 1 },
          data: slices.map((x) => ({ name: x.name, value: x.value, itemStyle: { color: this._color(x.i) },
            label: sliceLabel(x) })),
        }],
      };
    }

    async _draw() {
      if (!this._data || !this._plot || this._idle()) return;
      const echarts = await loadEcharts();
      if (!this._chart) {
        this._chart = echarts.init(this._plot, null, { renderer: "canvas" });
        // Fitted axes, 100 % shares and stack totals follow the series shown:
        // redraw when one is hidden or shown.
        this._chart.on("legendselectchanged", () => {
          this._slice = null;   // the tap or click left the slice
          if (this._refit) this._draw();
        });
        const zr = this._chart.getZr();
        const point = (ev) => {
          this._tip = [ev.offsetX, ev.offsetY];
          if (!ev.target) this._slice = null;
        };
        zr.on("mousemove", point);
        zr.on("click", point);   // a tap moves no pointer
        const slice = (ev) => { if (ev.componentType === "series") this._slice = ev.dataIndex; };
        this._chart.on("mouseover", slice);
        this._chart.on("click", slice);
        this._chart.on("mouseout", () => { this._slice = null; });
        zr.on("globalout", () => { this._tip = null; });
      } else if (this._chart.getWidth() !== this._plot.clientWidth
        || this._chart.getHeight() !== this._plot.clientHeight) this._chart.resize();
      this._stale = false;
      const css = getComputedStyle(this);
      const text = css.getPropertyValue("--primary-text-color").trim() || "#212121";
      const sub = css.getPropertyValue("--secondary-text-color").trim() || "#727272";
      const grid = css.getPropertyValue("--divider-color").trim() || "rgba(127,127,127,.2)";
      const cfg = this._config;
      const apex = cfg.apex_config || {};
      const width = this._plot.clientWidth || 400;
      const span = this._window.end - this._window.start;
      // Series hidden from the legend stay hidden: each draw replaces the
      // whole option, legend state included, and a live chart redraws every
      // few seconds.
      const prev = this._chart.getOption();
      const selected = Object.assign({}, prev && prev.legend && prev.legend[0] && prev.legend[0].selected);
      if (this._kind !== "line") {
        const pie = this._pieOption(text, width);
        pie.legend.selected = selected;
        this._setOption(pie);
        this._renderHeader();
        return;
      }

      // ---- y axes
      const ycfg = axisConfigs(cfg);
      const axisIndex = (s) => {
        if (!s.yaxis_id) return 0;
        const i = ycfg.findIndex((y) => y.id === s.yaxis_id);
        return i < 0 ? 0 : i;
      };
      const soft = (v, f) => typeof v === "string" && v.startsWith("~")
        ? (r) => f(r, parseFloat(v.slice(1)))
        : (typeof v === "number" ? v : undefined);
      // A second axis on the same side sits outside the first, as in apexcharts.
      const sideCount = { left: 0, right: 0 };
      const axes = ycfg.map((y, k) => ({
        type: "value",
        position: y.opposite ? "right" : "left",
        offset: AXIS_W * sideCount[y.opposite ? "right" : "left"]++,
        alignTicks: k > 0,                        // share the first axis's gridlines
        scale: true,                              // fit the data; zero only if it is in range
        minInterval: y.decimals !== undefined ? Math.pow(10, -y.decimals) : undefined,
        min: soft(y.min, (r, n) => Math.min(r.min, n)),
        max: soft(y.max, (r, n) => Math.max(r.max, n)),
        name: y.title || "", nameLocation: "middle", nameGap: 46,
        nameTextStyle: { color: y.titleColor || sub },
        axisLabel: {
          color: sub,
          formatter: y.decimals !== undefined ? (v) => formatNumber(v, y.decimals, true) : undefined,
        },
        splitLine: { show: k === 0, lineStyle: { color: grid, type: "dashed" } },
      }));

      // ---- series
      const stroke = apex.stroke || {};
      const defaultKind = { bar: "column", area: "area" }[apex.chart && apex.chart.type] || "line";
      const bar = (apex.plotOptions && apex.plotOptions.bar) || {};
      // A series with show.in_chart: false is only in the header. `shown`
      // maps each ECharts series (k) to its config series (i).
      const shown = this._series.map((s, i) => i)
        .filter((i) => !(this._series[i].show && this._series[i].show.in_chart === false));
      const names = uniqueNames(shown.map((i) => this._name(this._series[i])));
      const columnAxes = shown.filter((i) => (this._series[i].type || defaultKind) === "column")
        .map((i) => axisIndex(this._series[i]));
      let data = shown.map((i) => this._data[i]);
      if (cfg.stacked) data = alignForStack(data);
      const on = names.map((n) => selected[n] !== false);
      const axisOf = shown.map((i) => axisIndex(this._series[i]));

      // ---- stackType 100%: stacked series drawn as shares of their stack,
      // on axes from 0 to 100 % (-100 % with negatives). `real` keeps the
      // values for the tooltip and the labels.
      const real = data;
      const percent = !!(cfg.stacked && apex.chart && apex.chart.stackType === "100%");
      let pctAxes = new Set();
      if (percent) ({ data, axes: pctAxes } = percentStack(data, axisOf, on));
      const pctLimits = new Map([...pctAxes].map((a) => [a,
        { min: data.some((d, k) => axisOf[k] === a && d.some((p) => p[1] < 0)) ? -100 : 0, max: 100 }]));
      for (const [a, lim] of pctLimits) {
        Object.assign(axes[a], lim, { minInterval: undefined,
          axisLabel: Object.assign({}, axes[a].axisLabel, { formatter: (v) => `${formatNumber(v, 0)}%` }) });
      }
      const pctText = (v) => `${formatNumber(v, 0)}%`;
      // Stacked series share their timestamps: a point's place in `real`.
      const at = new Map(cfg.stacked && real.length ? real[0].map((p, n) => [p[0], n]) : []);
      const realValue = (k, t, v) => pctAxes.has(axisOf[k]) && at.has(t) ? real[k][at.get(t)][1] : v;

      // ---- data labels (show.datalabels, apex_config.dataLabels). Overlapping
      // labels are dropped. Lines get apexcharts' coloured chip; columns are
      // labelled past their end, or in the middle when stacked.
      const dl = apex.dataLabels || {};
      const modes = labelModes(shown.map((i) => this._series[i].show && this._series[i].show.datalabels), dl);
      const dlStyle = { fontSize: (dl.style && parseFloat(dl.style.fontSize)) || 12, fontWeight: 600,
        offset: [0, Number(dl.offsetY) || 0] };
      const chip = !(dl.background && dl.background.enabled === false);
      const stackTotal = (a, t) => real.reduce((sum, d, k) =>
        sum + (on[k] && axisOf[k] === a && Number.isFinite(d[at.get(t)][1]) ? d[at.get(t)][1] : 0), 0);
      const labelText = (k, s, p) => {
        const [t, v] = p.value;
        if (v === null || v === undefined) return "";
        if (modes[k] === "total" && cfg.stacked && at.has(t)) return this._num(s, stackTotal(axisOf[k], t));
        return pctAxes.has(axisOf[k]) ? pctText(v) : this._num(s, v);
      };

      const visualMap = [];
      const marks = [];
      const series = shown.map((i, k) => {
        const s = this._series[i];
        const kind = s.type || defaultKind;
        const color = this._color(i);
        const mode = modes[k];
        const base = {
          name: names[k], data: data[k], yAxisIndex: axisIndex(s),
          itemStyle: { color },
          emphasis: { disabled: true },
          stack: cfg.stacked ? `axis${axisIndex(s)}` : undefined,
          // Stacked: draw the lower series on top. A series that adds nothing
          // shares its top edge with the one below; drawn last, its stroke
          // would paint that edge its own colour, as if it tracked the series
          // below it.
          z: cfg.stacked ? 2 + shown.length - k : undefined,
        };
        if (s.color_threshold && s.color_threshold.length) {
          visualMap.push({ type: "piecewise", show: false, seriesIndex: k, dimension: 1,
            pieces: thresholdPieces(s.color_threshold) });
        }
        const ext = s.show && s.show.extremas;
        if (ext) {
          const fmt = (p) => {
            const v = Array.isArray(p.value) ? p.value[1] : p.value;
            return pctAxes.has(axisOf[k]) ? pctText(v) : this._num(s, v);
          };
          const label = { show: true, position: "top", color: text, fontSize: 11 };
          // A column's marks follow it to its place in the group. A line's
          // are points of their own, under its name (the legend hides both):
          // ECharts drops overlapping labels of series, not of markPoints.
          if (kind === "column") base.markPoint = {
            symbol: "circle", symbolSize: 6, silent: true, label: Object.assign({ formatter: fmt }, label),
            data: [ext !== "min" && { type: "max" }, ext !== "max" && { type: "min" }].filter(Boolean),
          };
          else marks.push({
            type: "scatter", name: names[k], yAxisIndex: axisOf[k], symbol: "circle", symbolSize: 6, z: 20,
            silent: true, tooltip: { show: false }, itemStyle: { color, opacity: 1 }, emphasis: { disabled: true },
            label, labelLayout: { hideOverlap: true },
            data: extremaPoints(data[k], ext).map(([t, v, n]) => ({
              value: [t, cfg.stacked ? stackedTop(data, axisOf, on, k, n) : v],
              label: { formatter: () => fmt({ value: v }) },
            })),
          });
        }
        if (kind === "column") {
          if (mode) {
            // Past the column's end (below a negative one); in the middle of
            // a stacked one, where the next would cover it, but its total
            // goes past the end.
            const end = !cfg.stacked || mode === "total";
            base.label = Object.assign({ show: true, position: end ? "top" : "inside",
              color: end ? text : "#fff", formatter: (p) => labelText(k, s, p) }, dlStyle);
            // In the middle: only where it fits (apexcharts' hideOverflowingLabels).
            base.labelLayout = end ? { hideOverlap: true } : (p) => ({ hideOverlap: true,
              fontSize: p.labelRect.width > p.rect.width || p.labelRect.height > p.rect.height ? 0 : undefined });
            if (end) base.data = data[k].map((p) => p[1] < 0 ? { value: p, label: { position: "bottom" } } : p);
          }
          return Object.assign(base, {
            type: "bar",
            barWidth: bar.columnWidth ? barWidth(bar.columnWidth, columnAxes, !!cfg.stacked) : undefined,
            barMaxWidth: bar.columnWidth ? undefined : 28,
            barGap: "10%",
            itemStyle: Object.assign({}, base.itemStyle, {
              color: gradientFill(apex.fill, color) || color,
              opacity: s.opacity !== undefined ? s.opacity : 1,
              borderRadius: bar.borderRadius ? [bar.borderRadius, bar.borderRadius, 0, 0] : 0,
            }),
          });
        }
        const curve = s.curve || stroke.curve || "smooth";
        const lw = s.stroke_width !== undefined ? s.stroke_width
          : typeof stroke.width === "number" ? stroke.width : 5;
        if (mode) {
          // ECharts labels a line's symbols: show them, too small to see.
          base.label = Object.assign({ show: true, position: "top", distance: 6,
            color: chip ? "#fff" : color, backgroundColor: chip ? color : undefined,
            borderRadius: 2, padding: chip ? [2, 4] : 0, formatter: (p) => labelText(k, s, p) }, dlStyle);
          base.labelLayout = { hideOverlap: true };
        }
        return Object.assign(base, {
          type: "line", showSymbol: !!mode, symbolSize: mode ? 0.1 : undefined, connectNulls: false,
          // More points than pixels (a day of an ungrouped power sensor is
          // tens of thousands): draw a subset that keeps the line's shape,
          // peaks and gaps. ECharts only samples when points outnumber pixels.
          sampling: "lttb",
          smooth: curve === "smooth" || curve === "monotoneCubic" ? 0.3 : false,
          smoothMonotone: "x",
          step: curve === "stepline" ? "end" : false,
          lineStyle: { width: lw, opacity: s.opacity !== undefined ? s.opacity : 1,
            type: seriesDash(stroke.dashArray, k) },
          areaStyle: kind !== "area" ? undefined : gradientFill(apex.fill, color)
            ? { color: gradientFill(apex.fill, color), opacity: s.opacity !== undefined ? s.opacity : 1 }
            : { opacity: s.opacity !== undefined ? s.opacity * 0.5 : 0.25 },
        });
      });

      // ---- shared gridlines where alignTicks won't do (see alignAxes):
      // zero at the same height, round steps on a 0-100 axis; fitted to the
      // series the legend shows
      const ext = axisExtents(data.map((d, k) => ({ axis: axisOf[k], data: d })).filter((x, k) => on[k]),
        axes.length, !!cfg.stacked);
      // A 100 % axis counts as set to its limits, labelled in whole percent.
      const ylim = ycfg.map((y, k) => pctLimits.has(k) ? Object.assign({}, y, pctLimits.get(k), { decimals: 0 }) : y);
      const fit = alignAxes(ylim.map((y, k) => {
        let [lo, hi] = ext[k] || [null, null];
        const sMin = soft(y.min, (r, n) => n), sMax = soft(y.max, (r, n) => n);
        if (typeof sMin === "function") lo = lo === null ? sMin() : Math.min(lo, sMin());
        if (typeof sMax === "function") hi = hi === null ? sMax() : Math.max(hi, sMax());
        return { lo, hi, decimals: y.decimals,
          min: typeof y.min === "number" ? y.min : undefined, max: typeof y.max === "number" ? y.max : undefined };
      }));
      // Fitted axes and shares follow what the legend shows: redraw on a toggle.
      this._refit = !!fit || !!cfg.stacked;
      (fit || []).forEach((z, k) => {
        if (!z) return;
        const y = ylim[k], unit = pctLimits.has(k) ? "%" : "";
        // Nothing labelled outside the axis's own min and max (a 0-100 %
        // axis extended below 0 to line up).
        const out = (v) => (typeof y.min === "number" && v < y.min - 1e-9 * Math.abs(z.interval))
          || (typeof y.max === "number" && v > y.max + 1e-9 * Math.abs(z.interval));
        // Without decimals, enough places for the step (2.5, 0.25; 33.3 for
        // a range that doesn't split evenly).
        const places = y.decimals !== undefined ? y.decimals
          : Math.max(0, Math.min(10, 2 - Math.floor(Math.log10(z.interval))));
        Object.assign(axes[k], {
          min: z.min, max: z.max, interval: z.interval, alignTicks: false,
          axisLabel: Object.assign({}, axes[k].axisLabel, {
            formatter: (v) => out(v) ? "" : formatNumber(v, places, y.decimals !== undefined && !unit) + unit,
          }),
        });
      });

      // ---- y annotations: a line and label, on the first axis. Dashed
      // unless strokeDashArray says otherwise, as in apexcharts.
      const notes = (apex.annotations && apex.annotations.yaxis) || [];
      if (notes.length) {
        const host = series.find((x) => x.yAxisIndex === 0) || series[0];
        host.markLine = {
          silent: true, symbol: "none",
          data: notes.map((n) => ({
            yAxis: n.y,
            lineStyle: { color: n.borderColor || sub, width: 1,
              type: dashPattern(n.strokeDashArray !== undefined ? n.strokeDashArray : 1) || "solid" },
            label: {
              show: !!(n.label && n.label.text), formatter: (n.label && n.label.text) || "",
              position: "insideEndTop", color: (n.label && n.label.style && n.label.style.color) || text,
              backgroundColor: n.label && n.label.style && n.label.style.background,
              padding: [2, 4], borderRadius: 2, fontSize: 11,
            },
          })),
        };
      }

      // ---- legend, with each series' current value as apexcharts-card shows it
      const legendCfg = apex.legend;
      const legend = legendCfg && legendCfg.show !== undefined ? legendCfg.show : series.length > 1;
      const index = Object.fromEntries(names.map((n, k) => [n, shown[k]]));
      const legendText = (name) => {
        const i = index[name], s = this._series[i];
        return s.show && s.show.legend_value === false ? name : `${name}: ${this._fmt(s, this._current(i))}`;
      };
      const rows = legend ? this._legendRows(series.map((s) => legendText(s.name)), width) : 0;
      // A long legend (auto-entities can match a dozen sensors) gets room
      // below the plot rather than squeezing it: the card grows past its set
      // height when the plot would be left less than MIN_PLOT_PX.
      // Labels above the points need room over the highest.
      const top = modes.some(Boolean) || shown.some((i) => (this._series[i].show || {}).extremas) ? 26 : 16;
      const xRoom = ((apex.xaxis && apex.xaxis.labels) || {}).show !== false ? 30 : 10;
      // Given rows in a sections view, the grid sets the height.
      const want = Math.max(this._height(), top + MIN_PLOT_PX + xRoom + rows * LEGEND_ROW);
      if (!this._fixedHeight() && this._plot.clientHeight !== want) {
        this._plot.style.height = `${want}px`;
        this._chart.resize();
      }

      // ---- x axis and tooltip time formats
      const xl = (apex.xaxis && apex.xaxis.labels) || {};
      const xfmt = xl.format || (span > 2 * 86400e3 && xl.datetimeFormatter && xl.datetimeFormatter.day)
        || defaultTimeFormat(span);
      // Monthly statistics placed at the end of their month are at 00:00 on
      // the next one's 1st: name the month just before. Beside series placed
      // otherwise, no one name fits.
      const atEnd = shown.filter((i) => (this._series[i].statistics || {}).align === "end").length;
      const monthly = shown.length > 0 && (atEnd === 0 || atEnd === shown.length)
        && shown.every((i) => isMonthly(this._series[i], this._data[i]));
      const back = monthly && atEnd ? 1 : 0;
      const tfmt = (apex.tooltip && apex.tooltip.x && apex.tooltip.x.format)
        || (monthly ? "MMM yyyy" : span <= 2 * 86400e3 ? "ddd HH:mm" : "ddd dd MMM");
      const xLabels = xl.show !== false;

      // A stack's total (net, when it has parts below zero), for each axis
      // that stacks two or more series of one unit. From the whole data: a
      // long line is drawn from a sample, and ECharts lists only the series
      // with a point at the time hovered.
      const totals = (items) => !cfg.stacked ? [] : [...new Set(axisOf)].flatMap((a) => {
        const item = items.find((it) => axisOf[it.seriesIndex] === a);
        const n = item && at.get(item.value[0]);
        const ks = shown.map((i, k) => k).filter((k) => on[k] && axisOf[k] === a);
        const of = (k) => this._series[shown[k]];
        if (n === undefined || ks.length < 2 || ks.some((k) => this._unit(of(k)) !== this._unit(of(ks[0])))) return [];
        const most = ks.reduce((x, y) => (this._places(of(y)) > this._places(of(x)) ? y : x));
        const word = ks.some((k) => real[k][n][1] < 0) ? "Net" : "Total";
        return [`${word}: <b>${escapeHtml(this._fmt(of(most), stackTotal(a, item.value[0])))}</b>`];
      });

      this._setOption({
        animation: false,
        textStyle: { color: text },
        grid: { left: 64 + AXIS_W * Math.max(sideCount.left - 1, 0),
          right: sideCount.right ? 64 + AXIS_W * (sideCount.right - 1) : 16,
          top, bottom: (xLabels ? 30 : 10) + rows * LEGEND_ROW },
        legend: { show: legend, data: names, bottom: 0, textStyle: { color: text, fontSize: 12 }, icon: "circle",
          itemWidth: 10, itemHeight: 10, itemGap: 14, formatter: legendText, selected },
        tooltip: {
          trigger: "axis",
          formatter: (items) => {
            if (!items.length) return "";
            return [formatTime(items[0].axisValue - back, tfmt), ...items.map((it) => {
              const k = it.seriesIndex, s = this._series[shown[k]];
              const [t, v] = Array.isArray(it.value) ? it.value : [null, it.value];
              // a 100 % stack: the value, then its share
              const share = pctAxes.has(axisOf[k]) ? ` (${pctText(v)})` : "";
              return `${it.marker}${escapeHtml(it.seriesName)}: <b>${escapeHtml(this._fmt(s, realValue(k, t, v)))}</b>${share}`;
            }), ...totals(items)].join("<br>");
          },
        },
        visualMap,
        xAxis: {
          type: "time", min: this._window.start, max: this._window.end,
          axisLabel: { show: xLabels, color: sub, hideOverlap: true, formatter: (v) => formatTime(v, xfmt) },
          splitLine: { show: false },
        },
        yAxis: axes,
        series: series.concat(marks),
      });
      this._describe(`chart from ${formatTime(this._window.start, tfmt)} to ${
        formatTime(Math.min(this._window.end, Date.now()), tfmt)}`,
        series.filter((x, k) => on[k]).map((x) => {
          const i = index[x.name];
          return `${x.name}: ${this._fmt(this._series[i], this._current(i))}`;
        }));
      this._renderHeader();
    }

    // What the chart shows, for screen readers: the canvas has no text.
    // "Battery: chart from Fri 12:00 to Sat 12:00. Power: -1,799 W; Charge: 66 %."
    _describe(what, items) {
      const title = (this._config.header || {}).title;
      const text = `${title ? `${title}: ` : ""}${what}.${items.length ? ` ${items.join("; ")}.` : ""}`;
      this._plot.setAttribute("role", "img");
      this._plot.setAttribute("aria-label", text.charAt(0).toUpperCase() + text.slice(1));
    }
  }

  if (!customElements.get("plotkit-card")) {
    customElements.define("plotkit-card", PlotkitCard);
    window.customCards = window.customCards || [];
    window.customCards.push({
      type: "plotkit-card", name: "Plotkit",
      description: "History charts drawn with Apache ECharts; reads apexcharts-card configs.",
      preview: false,
      documentationURL: "https://github.com/richy759/plotkit",
    });
    console.info(`%c PLOTKIT %c v${VERSION} `, "background:#555;color:#fff", "");
  }
}
