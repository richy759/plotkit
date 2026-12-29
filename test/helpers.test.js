// Tests for Plotkit's pure helpers (no DOM, no Home Assistant).
// Run with: node --test
import test from "node:test";
import assert from "node:assert/strict";

await import("../dist/plotkit.js");
const H = globalThis.__plotkit;

// Drop undefined fields, as a config read from YAML would not have them.
const clean = (x) => JSON.parse(JSON.stringify(x));
const local = (...a) => new Date(...a).getTime();

test("parseDuration", () => {
  assert.deepEqual(["5min", "24h", "30d", "-1min", "15min", "1w", "5m", "31day"].map(H.parseDuration),
    [300e3, 86400e3, 30 * 86400e3, -60e3, 900e3, 604800e3, 300e3, 31 * 86400e3]);
  assert.equal(H.parseDuration("1y"), 365.25 * 86400e3);
  assert.equal(H.parseDuration(undefined), null);
  assert.throws(() => H.parseDuration("5 fortnights"));
});

test("chartWindow", () => {
  const now = local(2026, 11, 5, 14, 30);
  assert.deepEqual(H.chartWindow({ graph_span: "24h", span: { start: "day" } }, now),
    { start: local(2026, 11, 5), end: local(2026, 11, 6) });
  const w = H.chartWindow({ graph_span: "30d", span: { end: "day" } }, now);
  assert.equal(w.end, local(2026, 11, 6));
  assert.equal(w.start, w.end - 30 * 86400e3);
  assert.deepEqual(H.chartWindow({ graph_span: "1h" }, now), { start: now - 3600e3, end: now });
  assert.equal(H.chartWindow({ graph_span: "30d", span: { start: "month", offset: "-1min" } }, now).start,
    local(2026, 10, 30, 23, 59));
});

test("groupBy: avg, a gap for unavailable, hold when empty", () => {
  const pts = [[0, 10], [60e3, 20], [400e3, null], [700e3, 40]];
  assert.deepEqual(H.groupBy(pts, 0, 1200e3, 1e12, 300e3, "avg", "last"),
    [[0, 20], [300e3, null], [600e3, 40], [900e3, 40]]);
});

test("groupBy: buckets stop at now", () => {
  const pts = [[0, 10], [60e3, 20], [400e3, null], [700e3, 40]];
  assert.deepEqual(H.groupBy(pts, 0, 1200e3, 650e3, 300e3, "last", "last"),
    [[0, 20], [300e3, null], [600e3, 40]]);
});

test("groupBy: the state from before the start is held, not aggregated", () => {
  assert.deepEqual(H.groupBy([[-5, 7]], 0, 900e3, 1e12, 300e3, "max", "last"),
    [[0, 7], [300e3, 7], [600e3, 7]]);
  // a monthly total that still shows last month's figure just after midnight
  assert.deepEqual(H.groupBy([[0, 28], [12, 93.4], [29, 90.1], [10e3, 0], [20e3, -0.01]],
    0, 600e3, 1e12, 300e3, "max", "last"), [[0, 0], [300e3, -0.01]]);
  // a change a few seconds in is real and is bucketed
  assert.deepEqual(H.groupBy([[0, 5], [3e3, 7]], 0, 600e3, 1e12, 300e3, "max", "last"),
    [[0, 7], [300e3, 7]]);
});

test("groupBy: fill and unknown func", () => {
  assert.deepEqual(H.groupBy([[10e3, 1]], 0, 900e3, 1e12, 300e3, "last", "zero"), [[0, 1], [300e3, 0], [600e3, 0]]);
  assert.deepEqual(H.groupBy([[10e3, 1]], 0, 900e3, 1e12, 300e3, "last", "null"), [[0, 1], [300e3, null], [600e3, null]]);
  assert.throws(() => H.groupBy([], 0, 1, 1, 1, "mode", "last"));
  assert.throws(() => H.groupBy([], 0, 1, 1, 1, undefined, "last"));
  // a zero or negative bucket would never reach the end
  assert.throws(() => H.groupBy([[0, 1]], 0, 900e3, 1e12, 0, "avg", "last"));
  assert.throws(() => H.groupBy([[0, 1]], 0, 900e3, 1e12, -300e3, "avg", "last"));
});

test("settleStart", () => {
  assert.deepEqual(H.settleStart([[0, 11.47], [5, 0.56], [13, 0.47], [12600, 0.48]], 0), [[0, 0.47], [12600, 0.48]]);
  assert.deepEqual(H.settleStart([[-50, 3], [0, 4], [9000, 5]], 0), [[0, 4], [9000, 5]]);
  assert.deepEqual(H.settleStart([[9000, 5]], 0), [[9000, 5]]);
});

test("dropBrief", () => {
  const p = [[0, 1], [10e3, 2], [10.5e3, -9], [11e3, 0], [12e3, 3], [60e3, 4]];
  assert.deepEqual(H.dropBrief(p, 15e3), [[12e3, 3], [60e3, 4]]);
  assert.deepEqual(H.dropBrief([[0, 1], [20e3, 2], [40e3, 3]], 15e3), [[0, 1], [20e3, 2], [40e3, 3]]);
  assert.deepEqual(H.dropBrief(p, 0), p);
  assert.deepEqual(H.dropBrief([[5, 1]], 15e3), [[5, 1]]);
});

test("historyPoints and statisticsPoints", () => {
  assert.deepEqual(H.historyPoints([{ s: "1.5", lu: 10 }, { s: "unavailable", lu: 20 }]), [[10000, 1.5], [20000, null]]);
  // a transform sees the raw state, so it can map "on"/"off"
  assert.deepEqual(H.historyPoints([{ s: "on", lu: 1 }, { s: "off", lu: 2 }], (x) => H.toNumber(x === "on" ? 1 : 0)),
    [[1000, 1], [2000, 0]]);
  assert.deepEqual([H.toNumber("2.5"), H.toNumber(3), H.toNumber(null), H.toNumber(undefined), H.toNumber("unknown"), H.toNumber(NaN)],
    [2.5, 3, null, null, null, null]);
  const rows = [{ start: 0, end: 3600e3, state: 5 }];
  assert.deepEqual(H.statisticsPoints(rows, "state"), [[1800e3, 5]]);
  assert.deepEqual(H.statisticsPoints(rows, "state", "start"), [[0, 5]]);
  assert.deepEqual(H.statisticsPoints(rows, "state", "end"), [[3600e3, 5]]);
});

test("makeTransform and mergeSeries", () => {
  assert.ok(Math.abs(H.makeTransform("return x * 0.621371;")(100) - 62.1371) < 1e-9);
  assert.equal(H.makeTransform(""), null);
  assert.deepEqual(H.mergeSeries({ type: "area", group_by: { func: "last", duration: "5m" } },
    { entity: "sensor.a", group_by: { func: "max" } }),
  { type: "area", entity: "sensor.a", group_by: { func: "max", duration: "5m" } });
});

test("ignoredKeys lists what is not drawn", () => {
  assert.deepEqual(H.ignoredKeys({
    type: "custom:plotkit-card", series: [{ entity: "sensor.a", invert: true }],
    apex_config: { fill: { type: "pattern", pattern: { style: "lines" } }, chart: { height: 200 } },
  }), ["series[].invert", "apex_config.fill.pattern"]);
  assert.deepEqual(H.ignoredKeys({ series: [{ entity: "sensor.a", ignore_brief: "15s", show: { in_chart: false } }] }), []);
});

test("formatTime and defaultTimeFormat", () => {
  const t = local(2026, 10, 6, 9, 5);
  assert.equal(H.formatTime(t, "dd MMM"), "06 Nov");
  assert.equal(H.formatTime(t, "HH:mm"), "09:05");
  assert.equal(H.formatTime(t, "ddd dd MMM yyyy"), "Fri 06 Nov 2026");
  assert.deepEqual([H.defaultTimeFormat(86400e3), H.defaultTimeFormat(30 * 86400e3)], ["HH:mm", "dd MMM"]);
});

test("formatNumber matches apexcharts-card", () => {
  assert.deepEqual([H.formatNumber(86.0, 1), H.formatNumber(-2982.34, 1), H.formatNumber(77.84, 1),
    H.formatNumber(-61, 0), H.formatNumber(-0.04, 1)], ["86", "-2,982.3", "77.8", "-61", "0"]);
});

test("lastValue skips gaps", () => {
  assert.equal(H.lastValue([[0, 1], [1, 2], [2, null]]), 2);
  assert.equal(H.lastValue([]), null);
});

test("color thresholds", () => {
  const th = [{ value: -100, color: "g" }, { value: 0, color: "g" }, { value: 0.01, color: "r" }];
  assert.deepEqual([-5, 0, 0.005, 0.01, 3, -500].map((v) => H.thresholdColor(th, v)), ["g", "g", "g", "r", "r", "g"]);
  assert.deepEqual(H.thresholdPieces(th),
    [{ color: "g", lt: 0 }, { color: "g", gte: 0, lt: 0.01 }, { color: "r", gte: 0.01 }]);
});

test("axisConfigs merges yaxis with apex_config.yaxis", () => {
  const ev = {
    yaxis: [{ id: "power" }, { id: "soc", opposite: true }],
    apex_config: { yaxis: [{ title: { text: "Power (W)" }, decimalsInFloat: 0 },
      { opposite: true, title: { text: "Charge (%)" }, min: 0, max: 100 }] },
  };
  assert.deepEqual(clean(H.axisConfigs(ev)), [
    { id: "power", decimals: 0, opposite: false, title: "Power (W)" },
    { id: "soc", min: 0, max: 100, opposite: true, title: "Charge (%)" }]);
  assert.deepEqual(clean(H.axisConfigs({ apex_config: { yaxis: { min: 10.5, max: 15, decimalsInFloat: 1 } } })),
    [{ min: 10.5, max: 15, decimals: 1, opposite: false }]);
});

test("alignForStack holds each series' last value, 0 before its first", () => {
  assert.deepEqual(H.alignForStack([[[0, 1], [5, 2]], [[5, 3], [9, 4]]]),
    [[[0, 1], [5, 2], [9, 2]], [[0, 0], [5, 3], [9, 4]]]);
  // two raw sensors that update at different moments: no saw-tooth to 0
  assert.deepEqual(H.alignForStack([[[0, 10], [20, 11]], [[10, 5], [30, null]]]),
    [[[0, 10], [10, 10], [20, 11], [30, 11]], [[0, 0], [10, 5], [20, 5], [30, 0]]]);
});

test("escapeHtml and uniqueNames", () => {
  assert.equal(H.escapeHtml(`<b>"Tom's" & co</b>`), "&lt;b&gt;&quot;Tom&#39;s&quot; &amp; co&lt;/b&gt;");
  assert.deepEqual(H.uniqueNames(["Power", "Power", "Solar", "Power"]), ["Power", "Power (2)", "Solar", "Power (3)"]);
});

test("mergeTail: keeps the old points, replaces the tail", () => {
  // old: two recorded states, a live state at 70 and the "now" point at 90
  const old = [[0, 1], [40, 2], [70, 3], [90, 3]];
  // fetched from since=50: the state at 50 (stamped 50), then a change at 70
  assert.deepEqual(H.mergeTail(old, [[50, 2], [70, 3], [95, 4]], 50, 0),
    [[0, 1], [40, 2], [70, 3], [95, 4]]);
  // the start-state row only repeats the held state: no extra point
  assert.deepEqual(H.mergeTail(old, [[50, 2]], 50, 0), [[0, 1], [40, 2]]);
  assert.deepEqual(H.mergeTail(old, [[30, 2], [60, 5]], 50, 0), [[0, 1], [40, 2], [60, 5]]);
  // a start state that differs (a change missed) is kept, moved to since
  assert.deepEqual(H.mergeTail(old, [[30, 7]], 50, 0), [[0, 1], [40, 2], [50, 7]]);
  // a gap is held too
  assert.deepEqual(H.mergeTail([[0, null]], [[50, null], [60, 1]], 50, 0), [[0, null], [60, 1]]);
  // nothing fetched (no such entity any more): the old points before since
  assert.deepEqual(H.mergeTail(old, [], 50, 0), [[0, 1], [40, 2]]);
});

test("mergeTail: a rolling window drops what has scrolled off", () => {
  const old = [[0, 1], [10, 2], [20, 3], [30, 4]];
  // start moved to 15: the state at 15 is 2
  assert.deepEqual(H.mergeTail(old, [[25, 5]], 25, 15), [[15, 2], [20, 3], [25, 5]]);
  // start exactly on a point: kept as it is
  assert.deepEqual(H.mergeTail(old, [[25, 5]], 25, 20), [[20, 3], [25, 5]]);
  // a window that moved past everything old (since = start): a full fetch
  assert.deepEqual(H.mergeTail(old, [[100, 9], [110, 8]], 100, 100), [[100, 9], [110, 8]]);
});

test("chartType and pieSize", () => {
  assert.equal(H.chartType({}), "line");
  assert.equal(H.chartType({ chart_type: "donut" }), "donut");
  assert.equal(H.chartType({ chart_type: "radialBar" }), "line");
  // zero, negative and unavailable values draw no slice
  assert.deepEqual([6.49, 0, -0.2, null, NaN, "1"].map(H.pieSize), [6.49, 0, 0, 0, 0, 0]);
});

test("withSeries: entities (auto-entities) stand in for series", () => {
  const c = { type: "x", series: [], entities: [{ entity: "sensor.a", name: "A" }, "sensor.b"] };
  assert.deepEqual(H.withSeries(c), { type: "x", series: [{ entity: "sensor.a", name: "A" }, { entity: "sensor.b" }] });
  assert.equal(c.entities.length, 2);   // the config passed in is left alone
  assert.deepEqual(H.withSeries({ series: [{ entity: "sensor.a" }] }), { series: [{ entity: "sensor.a" }] });
});

test("formatNumber: fixed keeps trailing zeros", () => {
  assert.equal(H.formatNumber(3.8, 2), "3.8");
  assert.equal(H.formatNumber(3.8, 2, true), "3.80");
  assert.equal(H.formatNumber(4, 2, true), "4.00");
  assert.equal(H.formatNumber(-2000, 0, true), "-2,000");
});

test("start_settle: a reset later than 2 s is still the starting state", () => {
  // last month's total, reset 10 s into the month
  const pts = [[0, 107.47], [10e3, 0], [3600e3, 1.2]];
  assert.deepEqual(H.settleStart(pts, 0), [[0, 107.47], [10e3, 0], [3600e3, 1.2]]);
  assert.deepEqual(H.settleStart(pts, 0, 60e3), [[0, 0], [3600e3, 1.2]]);
  assert.deepEqual(H.groupBy(pts, 0, 7200e3, 1e12, 3600e3, "max", "last", 60e3), [[0, 0], [3600e3, 1.2]]);
});

test("withAlpha and gradientFill", () => {
  assert.equal(H.withAlpha("#ff9800", 0.5), "rgba(255, 152, 0, 0.5)");
  assert.equal(H.withAlpha("#f90", 0.5), "rgba(255, 153, 0, 0.5)");
  assert.equal(H.withAlpha("rgb(3, 169, 244)", 0.05), "rgba(3, 169, 244, 0.05)");
  assert.equal(H.withAlpha("rgba(3, 169, 244, 0.9)", 0.4), "rgba(3, 169, 244, 0.4)");
  assert.equal(H.withAlpha("orange", 0.4), "orange");
  assert.equal(H.gradientFill(undefined, "#000"), null);
  assert.equal(H.gradientFill({ type: "solid" }, "#000"), null);
  assert.deepEqual(H.gradientFill({ type: "gradient", gradient: { opacityFrom: 0.5, opacityTo: 0.05 } }, "#000").colorStops,
    [{ offset: 0, color: "rgba(0, 0, 0, 0.5)" }, { offset: 1, color: "rgba(0, 0, 0, 0.05)" }]);
});

test("axisConfigs: title colour from either place", () => {
  const [a] = H.axisConfigs({ yaxis: [{ apex_config: { title: { text: "W", style: { color: "#f00" } } } }] });
  assert.equal(a.titleColor, "#f00");
  const [b] = H.axisConfigs({ apex_config: { yaxis: [{ title: { text: "V", style: { color: "#0f0" } } }] } });
  assert.equal(b.titleColor, "#0f0");
});

test("dashPattern and seriesDash: apexcharts dash settings", () => {
  assert.deepEqual(H.dashPattern(4), [4, 4]);
  assert.equal(H.dashPattern(0), "solid");
  assert.deepEqual(H.dashPattern("8 3 2 3"), [8, 3, 2, 3]);
  assert.deepEqual(H.dashPattern([5, 2]), [5, 2]);
  assert.deepEqual(H.dashPattern("6"), [6, 6]);
  assert.equal(H.dashPattern(undefined), null);
  assert.equal(H.dashPattern("dashed"), null);
  assert.equal(H.dashPattern(-1), null);
  // stroke.dashArray: one setting for all, or a list by series
  assert.deepEqual(H.seriesDash(5, 1), [5, 5]);
  assert.equal(H.seriesDash([0, 5], 0), "solid");
  assert.deepEqual(H.seriesDash([0, 5], 1), [5, 5]);
  assert.equal(H.seriesDash([0, 5], 2), "solid");
  assert.deepEqual(H.seriesDash(["8 3", 0], 0), [8, 3]);
  assert.equal(H.seriesDash(undefined, 0), "solid");
});

test("axisExtents: plain and stacked", () => {
  const a = { axis: 0, data: [[1, -200], [2, 300], [3, null]] };
  const b = { axis: 0, data: [[1, 100], [2, 400], [3, 50]] };
  const c = { axis: 1, data: [[1, 20], [2, 80], [3, 60]] };
  assert.deepEqual(H.axisExtents([a, b, c], 3, false), [[-200, 400], [20, 80], null]);
  // stacked: positives and negatives add up apart
  assert.deepEqual(H.axisExtents([a, b, c], 2, true), [[-200, 700], [20, 80]]);
  assert.deepEqual(H.axisExtents([{ axis: 0, data: [[1, 5], [2, 7]] }], 1, true), [[5, 7]]);
});

test("alignAxes: zero at the same height", () => {
  // battery power (W, mostly discharging) next to state of charge set to 0-100
  const [w, soc] = H.alignAxes([{ lo: -2300, hi: 700, decimals: 0 }, { lo: 30, hi: 90, min: 0, max: 100, decimals: 0 }]);
  assert.deepEqual(w, { min: -3000, max: 2000, interval: 1000 });
  assert.deepEqual(soc, { min: -150, max: 100, interval: 50 });
  for (const z of [w, soc]) {
    assert.equal(-z.min / (z.max - z.min), 0.6);   // zero 60% of the way up on both
    assert.ok(Number.isInteger(Math.round((z.max - z.min) / z.interval * 1e9) / 1e9));
  }
  // two automatic axes: every step a nice number
  const auto = H.alignAxes([{ lo: -2.3, hi: 0.7 }, { lo: 0, hi: 3000 }]);
  const parts = auto.map((z) => [-z.min / z.interval, z.max / z.interval]);
  assert.deepEqual(parts[0], parts[1]);
  for (const z of auto) assert.ok([1, 2, 2.5, 5].includes(Number((z.interval / 10 ** Math.floor(Math.log10(z.interval))).toPrecision(6))));
  assert.ok(auto[0].min <= -2.3 && auto[0].max >= 0.7 && auto[1].max >= 3000);
  // decimals 0: no step of 2.5
  const [i] = H.alignAxes([{ lo: -4, hi: 6, decimals: 0 }, { lo: 0, hi: 9, decimals: 0 }]);
  assert.ok(Number.isInteger(i.interval));
});

test("alignAxes: left to ECharts", () => {
  // one axis
  assert.equal(H.alignAxes([{ lo: -5, hi: 5 }]), null);
  // nothing below zero and no second axis set to a range: alignTicks does it
  assert.equal(H.alignAxes([{ lo: 0, hi: 3000 }, { lo: 20, hi: 80 }]), null);
  assert.equal(H.alignAxes([{ lo: 0, hi: 3000 }, { lo: 20, hi: 80, min: 0 }]), null);
  // the other axis doesn't reach zero (a temperature of 15-25 °C)
  assert.equal(H.alignAxes([{ lo: -500, hi: 500 }, { lo: 15, hi: 25 }]), null);
  // the first axis (the gridlines) doesn't reach zero
  assert.equal(H.alignAxes([{ lo: 15, hi: 25 }, { lo: -500, hi: 500 }, { lo: 0, hi: 9 }]), null);
  // no data on the other axis
  assert.equal(H.alignAxes([{ lo: -5, hi: 5 }, { lo: null, hi: null }]), null);
});

test("alignAxes: an axis outside the zero group still shares the gridlines", () => {
  const z = H.alignAxes([{ lo: -500, hi: 500 }, { lo: 15, hi: 25 }, { lo: 0, hi: 9 }]);
  const T = (a) => Math.round((a.max - a.min) / a.interval);
  assert.equal(T(z[1]), T(z[0]));
  assert.equal(T(z[2]), T(z[0]));
  assert.ok(z[1].min <= 15 && z[1].max >= 25);
  assert.equal(-z[0].min / (z[0].max - z[0].min), -z[2].min / (z[2].max - z[2].min));
  // a flat line (one value) is left to ECharts
  assert.equal(H.alignAxes([{ lo: -5, hi: 5 }, { lo: 0, hi: 9 }, { lo: 3, hi: 3 }])[2], null);
});

test("alignAxes: a second axis set to 0-100 gets round steps", () => {
  // solar power (W) next to a state of charge set to 0-100: was 0, 14.29, 28.57, ...
  const [w, soc] = H.alignAxes([{ lo: 0, hi: 3000 }, { lo: 30, hi: 90, min: 0, max: 100 }]);
  assert.deepEqual(soc, { min: 0, max: 100, interval: 25 });
  assert.deepEqual(w, { min: 0, max: 4000, interval: 1000 });
  // a temperature first: its own round steps over the same count
  const [t, s2] = H.alignAxes([{ lo: 15.2, hi: 24.6 }, { lo: 30, hi: 90, min: 0, max: 100 }]);
  assert.deepEqual(s2, { min: 0, max: 100, interval: 25 });
  assert.deepEqual(t, { min: 15, max: 25, interval: 2.5 });
  // a range that can't split into round steps still lines up
  const [a, b] = H.alignAxes([{ lo: 0, hi: 10 }, { lo: 1, hi: 6, min: 0, max: 7 }]);
  assert.equal(Math.round((b.max - b.min) / b.interval), Math.round((a.max - a.min) / a.interval));
  assert.deepEqual([b.min, b.max], [0, 7]);
});

test("ignoredKeys: stroke.dashArray is drawn", () => {
  assert.deepEqual(H.ignoredKeys({ apex_config: { stroke: { dashArray: [0, 5] } } }), []);
});

test("labelModes: which series are labelled", () => {
  // nothing asked for
  assert.deepEqual(H.labelModes([undefined, undefined], undefined), [null, null]);
  // show.datalabels on a series: only that one
  assert.deepEqual(H.labelModes([true, undefined], {}), ["value", null]);
  assert.deepEqual(H.labelModes([undefined, "total"], {}), [null, "total"]);
  // "percent" is for pies: a value elsewhere
  assert.deepEqual(H.labelModes(["percent"], {}), ["value"]);
  // apex_config.dataLabels.enabled: true with no series chosen labels all
  assert.deepEqual(H.labelModes([undefined, undefined], { enabled: true }), ["value", "value"]);
  // ... and enabled: false turns off what the series ask for
  assert.deepEqual(H.labelModes([true, true], { enabled: false }), [null, null]);
  // enabledOnSeries picks by index
  assert.deepEqual(H.labelModes([undefined, undefined, "total"], { enabled: true, enabledOnSeries: [0, 2] }),
    ["value", null, "total"]);
});

test("percentStack: shares of the stack", () => {
  const data = [[[1, 30], [2, 0]], [[1, 10], [2, 0]], [[1, 50], [2, 80]]];
  const { data: out, axes } = H.percentStack(data, [0, 0, 1], [true, true, true]);
  assert.deepEqual([...axes], [0]);   // axis 1 holds one series: left as it is
  assert.deepEqual(out, [[[1, 75], [2, 0]], [[1, 25], [2, 0]], [[1, 50], [2, 80]]]);
  // a series the legend hides counts in no total
  const three = [[[1, 20]], [[1, 20]], [[1, 60]]];
  assert.deepEqual(H.percentStack(three, [0, 0, 0], [true, false, true]).data.map((d) => d[0][1]), [25, 25, 75]);
  // negatives count by size
  assert.deepEqual(H.percentStack([[[1, -25]], [[1, 75]]], [0, 0], [true, true]).data, [[[1, -25]], [[1, 75]]]);
  // two shown on an axis, then one: no longer drawn in percent
  assert.deepEqual([...H.percentStack(three, [0, 0, 1], [true, false, true]).axes], []);
});

test("ignoredKeys: data labels and stackType are drawn", () => {
  assert.deepEqual(H.ignoredKeys({
    series: [{ entity: "sensor.a", show: { datalabels: "total" } }],
    apex_config: { chart: { stackType: "100%" },
      dataLabels: { enabled: true, enabledOnSeries: [0], offsetY: -4, style: { fontSize: "11px" }, background: { enabled: false } } },
  }), []);
});

test("generatedPoints: what a data_generator may return", () => {
  const t = Date.UTC(2026, 11, 19, 12);
  assert.deepEqual(H.generatedPoints([[t + 1800e3, 2], [new Date(t), "1.5"], ["2026-12-19T13:00:00Z", null]]),
    [[t, 1.5], [t + 1800e3, 2], [t + 3600e3, null]]);
  assert.deepEqual(H.generatedPoints([{ x: t, y: 3 }, { x: "not a time", y: 4 }, null]), [[t, 3]]);
  assert.deepEqual(H.generatedPoints([[t, "on"]]), [[t, null]]);
  assert.deepEqual(H.generatedPoints(undefined), []);
  assert.throws(() => H.generatedPoints({ a: 1 }));
});

test("makeGenerator: an async body with apexcharts-card's arguments", async () => {
  assert.equal(H.makeGenerator(""), null);
  const g = H.makeGenerator("return entity.attributes.f.map((p) => [p.t, p.v * 2 + (end - start)]);");
  const out = await g({ attributes: { f: [{ t: 1, v: 2 }] } }, new Date(0), new Date(10), {}, undefined, {});
  assert.deepEqual(out, [[1, 14]]);
  const a = H.makeGenerator("const x = await Promise.resolve(5); return [[0, x]];");
  assert.deepEqual(await a(), [[0, 5]]);
});

test("ignoredKeys: data_generator is drawn", () => {
  assert.deepEqual(H.ignoredKeys({ series: [{ entity: "sensor.a", data_generator: "return [];" }],
    grid_options: { columns: 6, rows: 4 } }), []);
});

test("addDuration: calendar units, 24h as a day, a short month's last day", () => {
  assert.equal(H.addDuration(local(2026, 11, 1), "1month"), local(2027, 0, 1));
  assert.equal(H.addDuration(local(2027, 0, 1), "1y", -1), local(2026, 0, 1));
  assert.equal(H.addDuration(local(2027, 2, 31), "1month", -1), local(2027, 1, 28));
  assert.equal(H.addDuration(local(2028, 1, 29), "1y"), local(2029, 1, 28));
  assert.equal(H.addDuration(local(2027, 2, 28), "24h"), local(2027, 2, 29));
  assert.equal(H.addDuration(local(2026, 9, 25), "1d"), local(2026, 9, 26));
  assert.equal(H.addDuration(local(2027, 2, 25), "1w"), local(2027, 3, 1));
  assert.equal(H.addDuration(local(2026, 5, 1), "-1min"), local(2026, 4, 31, 23, 59));
  assert.equal(H.addDuration(local(2026, 5, 1), "+28h"), local(2026, 5, 2, 4));
  assert.equal(H.addDuration(1000, "1.5d"), 1000 + 1.5 * 86400e3);
  assert.equal(H.addDuration(1000, undefined), 1000);
  assert.throws(() => H.addDuration(0, "5 fortnights"));
});

test("chartWindow: a pinned window follows the calendar", () => {
  const w = (graph_span, span, ...at) => H.chartWindow({ graph_span, span }, local(...at));
  assert.deepEqual(w("1month", { start: "month" }, 2026, 11, 31, 12),
    { start: local(2026, 11, 1), end: local(2027, 0, 1) });
  assert.deepEqual(w("1month", { start: "month", offset: "-1min" }, 2026, 11, 31, 12),
    { start: local(2026, 10, 30, 23, 59), end: local(2026, 11, 31, 23, 59) });
  assert.deepEqual(w("1y", { end: "month" }, 2026, 11, 29), { start: local(2026, 0, 1), end: local(2027, 0, 1) });
  // the days the clocks change (in a zone that has them)
  assert.deepEqual(w("24h", { start: "day" }, 2026, 9, 25, 12), { start: local(2026, 9, 25), end: local(2026, 9, 26) });
  assert.deepEqual(w("24h", { start: "day" }, 2027, 2, 28, 12), { start: local(2027, 2, 28), end: local(2027, 2, 29) });
  assert.deepEqual(w("30d", { end: "day" }, 2026, 10, 5, 12), { start: local(2026, 9, 7), end: local(2026, 10, 6) });
});

test("groupBy: day buckets start at midnight across a clock change", () => {
  // a daily total that climbs from 0 to 24 through each day
  const from = local(2027, 2, 26), to = local(2027, 2, 31), pts = [];
  for (let t = from; t < to; t += 600e3) pts.push([t, new Date(t).getHours() + new Date(t).getMinutes() / 60]);
  const day = H.bucketStep({ graph_span: "5d", span: { start: "day" } }, "1d", from + 3600e3);
  const got = H.groupBy(pts, from, to, to, day, "last", "last", 0);
  assert.deepEqual(got.slice(0, 5).map((p) => p[0]), [26, 27, 28, 29, 30].map((d) => local(2027, 2, d)));
  assert.ok(got.slice(0, 5).every((p) => p[1] > 23.8));
});

test("bucketStep: the calendar in a pinned window, fixed in a rolling one", () => {
  const at = local(2026, 11, 29, 18), edges = (config, d, n) => {
    const step = H.bucketStep(config, d, at);
    return Array.from({ length: n }, (x, k) => step(k));
  };
  assert.deepEqual(edges({ graph_span: "1y", span: { end: "month" } }, "1month", 3),
    [local(2026, 0, 1), local(2026, 1, 1), local(2026, 2, 1)]);
  // the offset shifts each edge: one bucket for the month, not one and a day
  assert.deepEqual(edges({ graph_span: "1month", span: { start: "month", offset: "-1min" } }, "1month", 2),
    [local(2026, 10, 30, 23, 59), local(2026, 11, 31, 23, 59)]);
  assert.equal(H.bucketStep({ graph_span: "7d" }, "1d", at), 86400e3);
  assert.throws(() => H.groupBy([[0, 1]], 0, 900e3, 1e12, H.bucketStep({ span: { start: "day" } }, "0min", at), "avg", "last"));
  // a rolling year in months stays 12 equal buckets
  const w = H.chartWindow({ graph_span: "1y" }, at);
  assert.equal(H.groupBy([[w.start, 1]], w.start, w.end, at - 1, H.bucketStep({ graph_span: "1y" }, "1month", at), "last", "last").length, 12);
});

test("money: the symbol first, its decimals kept", () => {
  assert.deepEqual(["£", "€", " $ ", "kWh", "£/kWh", "", undefined].map(H.isCurrency),
    [true, true, true, false, false, false, false]);
  assert.equal(H.formatMoney(4.6, "£", 2), "£4.60");
  assert.equal(H.formatMoney(-2.1, "£", 2), "-£2.10");
  assert.equal(H.formatMoney(-0.001, "£", 2), "£0.00");
  assert.equal(H.formatMoney(1234.5, "£", 0), "£1,235");
});

test("isMonthly", () => {
  const first = [[local(2026, 6, 1), 1], [local(2026, 7, 1), 2]];
  assert.equal(H.isMonthly({ statistics: { period: "month" } }, []), true);
  assert.equal(H.isMonthly({ statistics: { period: "day" } }, first), false);
  assert.equal(H.isMonthly({ group_by: { duration: "1month", func: "last" } }, first), true);
  assert.equal(H.isMonthly({ group_by: { duration: "1month", func: "last" } }, [[local(2026, 10, 30, 23, 59), 1]]), false);
  assert.equal(H.isMonthly({ group_by: { duration: "3month", func: "sum" } }, first), false);
  assert.equal(H.isMonthly({ group_by: { duration: "1min", func: "last" } }, first), false);
  assert.equal(H.isMonthly({ data_generator: "x" }, first), true);
  assert.equal(H.isMonthly({ data_generator: "x" }, [[local(2026, 6, 1, 12), 1], [local(2026, 6, 2, 12), 2]]), false);
  assert.equal(H.isMonthly({ data_generator: "x" }, first.slice(0, 1)), false);
  assert.equal(H.isMonthly({}, first), false);
});

test("barWidth: stacked columns don't share their width", () => {
  assert.equal(H.barWidth("80%", [0, 0], false), "40%");
  assert.equal(H.barWidth("80%", [0, 0, 0], true), "80%");
  assert.equal(H.barWidth("80%", [0, 0, 1], true), "40%");
  assert.equal(H.barWidth("630%", [0, 0], true), "100%");
});

test("extremaPoints and stackedTop", () => {
  const p = [[1, 5], [2, null], [3, 9], [4, 9], [5, -2]];
  assert.deepEqual(H.extremaPoints(p, true), [[3, 9, 2], [5, -2, 4]]);
  assert.deepEqual(H.extremaPoints(p, "min"), [[5, -2, 4]]);
  assert.deepEqual(H.extremaPoints([[1, 4], [2, 4]], true), [[1, 4, 0]]);
  assert.deepEqual(H.extremaPoints([[1, null]], true), []);
  const d = [[[1, 2]], [[1, -3]], [[1, 4]], [[1, 5]]];
  assert.equal(H.stackedTop(d, [0, 0, 0, 0], [true, true, true, true], 3, 0), 11);
  assert.equal(H.stackedTop(d, [0, 0, 0, 0], [false, true, true, true], 3, 0), 9);
  assert.equal(H.stackedTop(d, [0, 0, 1, 0], [true, true, true, true], 3, 0), 7);
  assert.equal(H.stackedTop(d, [0, 0, 0, 0], [true, true, true, true], 1, 0), -3);
  // a 0 sits on whatever is nearest below it, below zero too
  assert.equal(H.stackedTop([[[1, -3]], [[1, 0]]], [0, 0], [true, true], 1, 0), -3);
  assert.equal(H.stackedTop([[[1, 2]], [[1, -3]], [[1, 0]]], [0, 0, 0], [true, true, true], 2, 0), -3);
});
