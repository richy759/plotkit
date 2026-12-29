# Plotkit

History charts for Home Assistant dashboards, drawn with
[Apache ECharts](https://echarts.apache.org/). Plotkit reads
[apexcharts-card](https://github.com/RomRider/apexcharts-card) configurations:
change `type: custom:apexcharts-card` to `type: custom:plotkit-card` and the
chart draws.

![Two Plotkit charts: monthly solar profit and battery savings as columns, and a day of grid power as a line with its highest and lowest points marked](docs/screenshot.png)

<!-- ha-marketplace:exclude-start -->
[![Open in the Home Assistant Marketplace](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/marketplace_repository/?owner=richy759&repository=plotkit&category=plugin)
<!-- ha-marketplace:exclude-end -->

## Why

apexcharts-card was archived on 4 December 2026, after ApexCharts.js moved to
a licence that needs a paid OEM licence to ship it inside a tool like that.
Existing cards keep working, but get no more fixes. Plotkit draws the same
configurations with Apache ECharts (Apache-2.0), the library Home Assistant's
own charts use.

It is not a clone. Where apexcharts-card does something odd, Plotkit does
the simple thing instead; see [Differences](#differences-from-apexcharts-card).

## Install

### Home Assistant Marketplace (2026.11 and later)

1. **Settings > Marketplace > Add from link**.
2. Enter `richy759/plotkit`. If asked for the type, pick **Dashboard**.
3. Open Plotkit and install it. The Marketplace adds the dashboard resource.
4. Reload the browser.

Adding a repository from a link needs the Marketplace's GitHub connection.

### HACS (before 2026.11)

**HACS > ⋮ > Custom repositories**, add `https://github.com/richy759/plotkit`
with the category **Dashboard**, then download Plotkit and reload the browser.

### Manual

1. Copy everything in `dist/` to `config/www/plotkit/` (the card loads
   `echarts.esm.min.js` from the same folder).
2. **Settings > Dashboards > ⋮ > Resources > Add resource**:
   `/local/plotkit/plotkit.js`, type **JavaScript module**.
3. Reload the browser.

## Moving a chart from apexcharts-card

```yaml
type: custom:plotkit-card        # was custom:apexcharts-card
header:
  show: true
  title: Today
  show_states: true
graph_span: 24h
span:
  start: day
series:
  - entity: sensor.battery_level
    group_by:
      duration: 5min
      func: last
```

The two cards can run side by side: put a copy next to the original and
compare. Options Plotkit does not draw are listed at the foot of the card
("not drawn: ..."), so nothing is lost silently. `show_ignored: false` hides
that line.

## Configuration

Everything below works as it does in apexcharts-card unless a note says
otherwise.

### Card

| Option | Notes |
|---|---|
| `header.show`, `header.title`, `header.show_states`, `header.colorize_states` | The header shows each series' last plotted value. |
| `graph_span` | Durations like `24h`, `30d`, `1month`, `1y`. Units: `ms`, `s`, `min`/`m`, `h`, `d`, `w`, `month`/`mo`, `y`. With `span.start` or `span.end`, days, weeks, months and years follow the calendar (`24h` counts as a day): `1month` from the start of a month is that month. |
| `span.start`, `span.end`, `span.offset` | `minute`, `hour`, `day`, `week` (Monday), `month`, `year`. |
| `update_interval` | How often new history is fetched. Default `5min`; state changes are added live in between. Each fetch asks only for what is new since the last one (the whole window again every 6 hours). |
| `chart_type` | `line` (the default: lines, areas and columns), `pie` or `donut`; see [Pie and donut](#pie-and-donut). Other types draw as lines and are listed as not drawn. |
| `stacked` | Stacks series that share a y axis. With `apex_config.chart.stackType: 100%`, as shares of the stack. |
| `yaxis[]` | `id`, `min`, `max` (a number, or `~n` for a soft limit), `decimals`, `opposite`, `apex_config.title.text`, `apex_config.title.style.color`. `decimals` labels the axis with exactly that many places, and is how many its series show (legend, header, tooltip) unless they set `float_precision`. |
| `all_series_config` | Defaults for every series. |
| `entities` | Stands in for `series`, as in apexcharts-card. This is how [auto-entities](https://github.com/thomasloven/lovelace-auto-entities) fills a chart with the sensors it matched; an entry may be a bare entity id. |
| `show_ignored` | Plotkit only. `false` hides the "not drawn" line. |
| `grid_options` | Sections views. A chart takes a section's full width (6 of 12 columns at the least) and its own height; given `rows` (the resize handle), it fills them. |

### Series

| Option | Notes |
|---|---|
| `entity`, `name`, `unit`, `float_precision`, `color`, `opacity`, `stroke_width` | `name` falls back to the entity's friendly name. |
| `type` | `line`, `area` or `column`. |
| `curve` | `smooth`, `straight`, `stepline` (`monotoneCubic` draws as `smooth`). |
| `group_by.duration`, `group_by.func`, `group_by.fill` | `func`: `avg`, `min`, `max`, `first`, `last`, `sum`, `delta`, `median`, or `raw` (the default: not grouped). With `span.start` or `span.end`, durations in days, weeks and months follow the calendar. `fill`: `last`, `zero`, `null`. |
| `statistics.type`, `statistics.period`, `statistics.align` | Long-term statistics. `align` defaults to `middle`. |
| `data_generator` | JavaScript body that returns the series' points, in place of its history: see [data_generator](#data_generator). |
| `transform` | JavaScript body with `x` (the state as Home Assistant has it, so `'on'` is a string), `hass` and `entity`. Return a number, or `null` for a gap. |
| `yaxis_id` | Which `yaxis` entry the series uses. |
| `show.in_header` | `true`, `false` or `raw` (the live state rather than the last plotted value). |
| `show.in_chart` | `false` shows the series in the header only. |
| `show.legend_value`, `show.extremas`, `show.header_color_threshold` | |
| `show.datalabels` | `true` labels each point with its value (no unit, the series' precision); `total` with the stack's total when `stacked`. On a pie or donut: `true` the value, `false` no label; left out, the share. See [Data labels](#data-labels). |
| `color_threshold[]` | `value` and `color`. No `experimental` flag needed. |
| `ignore_brief` | Plotkit only, see below. |
| `start_settle` | Plotkit only, see [No spike at the start](#differences-from-apexcharts-card). Default `2s`. |

### apex_config

Only these parts of `apex_config` are read:

- `chart.height`, `chart.type` (default series type)
- `chart.stackType: 100%` with `stacked: true`: each stacked series is drawn
  as its share of the stack, on an axis from 0 to 100 %; the tooltip gives the
  value and its share. Lines and areas as well as columns, on each axis that
  holds two or more series (a lone series beside them stays as it is).
- `dataLabels.enabled`, `.enabledOnSeries`, `.offsetY`, `.style.fontSize`,
  `.background.enabled`; see [Data labels](#data-labels)
- `colors`
- `legend.show`
- `stroke.width`, `stroke.curve`
- `stroke.dashArray`: a number draws dashes and gaps of that length (`0` is
  solid), a string such as `"8 3 2 3"` is the pattern; a list gives one of
  these to each series in turn. Lines and areas only.
- `plotOptions.bar.columnWidth`: how much of a time step the columns fill, at
  most `100%`. Columns side by side share it; stacked ones don't.
- `plotOptions.bar.borderRadius`
- `xaxis.labels.format`, `xaxis.labels.show`, `xaxis.labels.datetimeFormatter.day`
- `tooltip.x.format`
- `annotations.yaxis[]`: `y`, `borderColor`, `strokeDashArray`, `label.text`, `label.style`.
  `strokeDashArray` works as `stroke.dashArray` does; left out, it is `1`
  (a dotted line), as in apexcharts.
- `fill.type: gradient` with `fill.gradient.opacityFrom` / `opacityTo`: areas and
  columns fade from top to bottom (`shadeIntensity` and `stops` are not used)
- `yaxis` (an object for every axis, or a list by position): `min`, `max`,
  `decimalsInFloat`, `opposite`, `title.text`, `title.style.color`

Accepted but with no effect: `fill_raw`,
`apex_config.chart.toolbar`, `apex_config.stroke.show`,
`apex_config.xaxis.type`, `apex_config.yaxis.forceNiceScale`.

Not drawn (listed at the foot of the card): pattern and image fills,
formatter functions (`EVAL:` in tooltips and axis
labels), axis title styles other than the colour, and anything else not named
above.

### Pie and donut

```yaml
type: custom:plotkit-card
chart_type: donut
header:
  show: true
  title: Savings today
graph_span: 24h
span:
  start: day
series:
  - entity: sensor.tariff_saving_today
    name: Tariff
  - entity: sensor.battery_saving_today
    name: Battery
  - entity: sensor.solar_saving_today
    name: Solar
```

Each series is one slice, sized by its current value: the value the header
would show (the last plotted value, after `group_by`, or the live state with
`show.in_header: raw`). Slices are labelled with their share; the legend and
tooltip give the values.

A slice whose value is zero, negative or unavailable is not drawn, but stays
in the legend with its value. A donut shows the total in its middle when the
series share a unit; a negative value counts against it, so the middle
matches a sensor that adds the same parts up.

### Data labels

```yaml
series:
  - entity: sensor.solar_energy_today
    type: column
    group_by:
      duration: 1d
      func: max
    show:
      datalabels: true
```

A series with `show.datalabels` is labelled; `apex_config.dataLabels.enabled`
overrides that (`true` with no series chosen labels every series, `false`
none), and `enabledOnSeries` picks series by their place in the chart (from
0), as in apexcharts-card.

Labels that would overlap are dropped. A line's labels sit above its points
on a chip of its colour (`background.enabled: false` for plain text). A
column's label sits past its end, below a negative one; in a stack, in the
middle of its part, where it fits, and a `total` label on top.

### data_generator

```yaml
graph_span: 24h
span:
  start: day
series:
  - entity: sensor.solcast_pv_forecast_forecast_today
    name: Forecast
    unit: kW
    data_generator: |
      return entity.attributes.detailedForecast.map((p) => [p.period_start, p.pv_estimate]);
```

As in apexcharts-card: the body runs as an `async` function given `entity`
(the entity's state object), `start` and `end` (the chart's window, as
Dates), `hass` and `variables` (always `{}`). `moment` is not provided: use
`Date`. It returns `[time, value]` (or `{x, y}`) points, the time as
milliseconds, a Date or a date string. No history is fetched for the
series; the body runs again when its entity changes and at each
`update_interval`. Its points may lie ahead of now (a forecast), and
`group_by` groups them all; `transform` is not applied. The header and
legend show its last point.

### `ignore_brief`

```yaml
series:
  - entity: sensor.daily_savings
    ignore_brief: 15s
```

Drops states that lasted less than the given time, so a glitch is not drawn:
a template sensor showing nonsense for a second while Home Assistant
restarts, or a total that blips while the sensors it adds up update one after
the other. The latest state is always kept.

Use it only on sensors that change slowly. On a sensor that really updates
every few seconds (power, energy counters), most of its readings last less
than 15 seconds and would be dropped.

## Differences from apexcharts-card

- **Lines stop at now.** apexcharts-card draws a flat line to the end of the
  span; Plotkit stops at the latest data.
- **No spike at the start of a daily or monthly chart.** A total that resets
  at midnight usually writes the old figure again a few milliseconds after
  midnight. Plotkit takes anything in the first 2 seconds of the window as
  the starting state. A sensor that resets later than that can set
  `start_settle` (a duration such as `30s`) on its series, or in
  `all_series_config`.
- **The options you write are drawn.** apexcharts-card 2.2 ignores
  `stacked: true` on area charts, needs an experimental flag for
  `color_threshold`, ignores `apex_config.colors`, and ignores
  `apex_config.yaxis` when the card has a `yaxis` list. Plotkit uses them, so
  a chart can look different after the switch; that is what its YAML asked
  for.
- **Daily statistics bars sit on their own day.** apexcharts-card 2.2 draws
  them a day late.
- **Axis ticks are round numbers**, and a second axis lines up with the first
  axis's gridlines. That holds for a second axis set to a `min` and `max`
  too (a 0-100 % axis reads 0, 25, 50, 75, 100, not 14.29, 28.57, ...).
- **Zero is at the same height on every y axis that reaches it** when one
  of them goes below zero (battery charge and discharge in W next to its
  charge in %), as long as the first axis reaches zero. An axis set to
  `min: 0` is extended below zero to line up, and that part is left
  unlabelled.
- **A series hidden from the legend stays hidden** while the chart updates.
- Stacked series hold their last value between their own updates, so two
  sensors that update at different moments stack smoothly.
- **A chart that can't be seen does nothing**: on a hidden page (another
  browser tab, the app in the background) or off screen (further down a
  long view, a closed popup), it fetches, follows and draws nothing. Coming
  into view, one fetch catches it up, so a chart further down a long view
  fills in as it scrolls into sight.
- **Live changes redraw at most once per pixel the chart moves** (between 2
  and 10 seconds); the header follows every change, the legend's values the
  redraw.
- A line with more points than the chart has pixels (a day of an ungrouped
  power sensor) is drawn from a subset that keeps its shape, peaks and gaps
  (ECharts' LTTB sampling). The tooltip shows the points drawn.
- **Pie and donut slices are labelled with their share** (`84%`), not their
  value, unless the series sets `show.datalabels: true`, and a donut has the
  total in its middle.
- **Column labels sit past the column's end**, not inside its top, and
  overlapping labels are dropped.
- **Months and clock changes**: a pinned window and day, week or month
  buckets follow the calendar, so daily bars start at midnight all year.
- **Money reads as money**: a unit that is a currency symbol goes before the
  number, with its decimals kept (`£4.60`), to 2 places unless the series or
  its axis sets another number.
- **The tooltip of a stacked chart ends with the total** (`Net` when some of
  it is below zero), and a chart of monthly figures names the month.
- **`show.extremas` labels that would overlap are dropped** on lines and areas.
- **Each chart has a text description for screen readers**: its title, time
  span and each series' value.
- **A series shows its axis's `decimals`** when it sets no
  `float_precision`; apexcharts-card shows 1 place whatever the axis says.
- **A long legend makes the card taller** rather than squeezing the plot:
  the plot keeps at least 160 px however many series there are. A second y
  axis on the same side sits outside the first.
- No zoom toolbar, no visual editor yet.

## Development

<!-- ha-marketplace:exclude-start -->
The card is one file, `dist/plotkit.js`, with no build step. Its pure
helpers are tested with Node's test runner:

```sh
node --test
```

`dist/echarts.esm.min.js` is Apache ECharts 6.1.0, unmodified (the ESM build
from npm).

**Releasing:** bump `VERSION` in `dist/plotkit.js` and `package.json`, then
publish a GitHub release tagged `vX.Y.Z`. Do not attach `plotkit.js` to the
release as an asset: the Marketplace would install that one file and not the
ECharts file beside it in `dist/`.
<!-- ha-marketplace:exclude-end -->

## Licence

MIT, see [LICENSE](LICENSE). Apache ECharts is licensed under the Apache
License 2.0; see [dist/LICENSE-echarts](dist/LICENSE-echarts) and
[dist/NOTICE-echarts](dist/NOTICE-echarts).
