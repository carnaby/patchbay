/**
 * Turns a chart widget config + a data table into an ECharts option object.
 *
 * This is pure and framework-free on purpose: the browser feeds the result to
 * a canvas renderer, while the server feeds the exact same object to ECharts'
 * SSR SVG renderer to produce PNG snapshots an agent can look at.
 */
import { type ColorMap, mappedColor, seriesColors } from './colors.ts';
import { DIMMED_OPACITY, type Selection } from './cross-filter.ts';
import { formatNumber, formatTime } from './format.ts';
import { type ChartConfig, type GaugeConfig, REFERENCE_LINE_KINDS } from './schema.ts';
import { referenceLineValue } from './stats.ts';
import { columnType, type DataTable, type Scalar } from './table.ts';
import { type ChartTheme, MAX_SERIES, resolveColor } from './theme.ts';

type Option = Record<string, unknown>;

export interface ChartBuildOptions {
  animation?: boolean;
  /** Static renders (snapshots) have no hover, so a few direct labels help. */
  static?: boolean;
  /** Dashboard-wide entity colours (`doc.colors`). */
  entityColors?: ColorMap | undefined;
  /** The item a cross-filter selects (proposal 0010): the others are dimmed, never recoloured. */
  selection?: Selection | null;
  /**
   * What a click on this chart picks, when it has a cross-filter. A line only receives clicks on its symbols, and
   * hides them above 40 rows: by 'series' the line itself is made clickable, by 'x' the symbols stay (they carry the
   * click and the dimming of a category).
   */
  clickable?: 'x' | 'series';
}

/** The key that collects folded series; maps fold entities the same way. */
export const OTHER = 'Other';

function baseOption(theme: ChartTheme, opts: ChartBuildOptions): Option {
  return {
    animation: opts.animation ?? true,
    animationDuration: 300,
    animationDurationUpdate: 300,
    backgroundColor: 'transparent',
    color: theme.categorical,
    textStyle: { fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif', color: theme.textSecondary },
    grid: { left: 8, right: 16, top: 16, bottom: 8, containLabel: true },
  };
}

function axisStyle(theme: ChartTheme) {
  return {
    axisLine: { lineStyle: { color: theme.axis } },
    axisTick: { show: false },
    axisLabel: { color: theme.muted, hideOverlap: true },
    splitLine: { lineStyle: { color: theme.grid, type: 'solid' } },
  };
}

function tooltip(theme: ChartTheme, trigger: 'axis' | 'item', config: ChartConfig) {
  return {
    trigger,
    confine: true,
    backgroundColor: theme.surface,
    borderColor: theme.axis,
    textStyle: { color: theme.textPrimary },
    axisPointer: { type: trigger === 'axis' ? 'line' : 'none', lineStyle: { color: theme.axis } },
    valueFormatter: (v: unknown) =>
      typeof v === 'number' ? formatNumber(v, config.format) : String(v ?? '-'),
  };
}

// One collator for every sort: localeCompare with a locale builds a new one per comparison, which made 10,000 series
// values cost seconds of the server's main thread.
const nameOrder = new Intl.Collator('en', { numeric: true });
export const byName = (a: string, b: string) => nameOrder.compare(a, b);

/** Distinct values in order of first appearance; a missing value is called "(empty)". */
export function distinctKeys(values: Iterable<Scalar>): string[] {
  const set = new Set<string>();
  for (const v of values) set.add(v === null ? '(empty)' : String(v));
  return [...set];
}

/** Computes what widgets on the same table and columns share, once per `key`. */
export type Shared = (key: string, compute: () => string[]) => string[];

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/**
 * The `count` first of `keys` by name, ties in the order given, found in one pass: sorting all of them is what
 * made thousands of series values slow. Equal to `[...keys].sort(byName).slice(0, count)`.
 *
 * The keys are visited in a scattered order, not as given: rows often come newest first, so the names descend, every
 * one beats the worst of the list and is inserted at the cost of about 8 comparisons. Scattered, almost all are
 * rejected by one comparison whatever the order. A tie is broken by the position in `keys`, so the result is the same.
 */
function smallest(keys: readonly string[], count: number): string[] {
  if (count <= 0) return [];
  const best: { key: string; at: number }[] = [];
  const before = (a: { key: string; at: number }, b: { key: string; at: number }) =>
    byName(a.key, b.key) || a.at - b.at;
  // A step coprime to the length visits every position once; a fixed one keeps the result reproducible.
  let step = Math.floor(keys.length * 0.618) + 1;
  while (gcd(step, keys.length) !== 1) step++;
  for (let n = 0, at = 0; n < keys.length; n++, at = (at + step) % keys.length) {
    const item = { key: keys[at]!, at };
    if (best.length === count && before(best[count - 1]!, item) <= 0) continue;
    let i = best.length;
    while (i > 0 && before(item, best[i - 1]!) < 0) i--;
    best.splice(i, 0, item);
    if (best.length > count) best.pop();
  }
  return best.map((b) => b.key);
}

/**
 * Distinct keys (`distinctKeys`) sorted by name, folding the tail into "Other". Keys with a colour of their
 * own are kept out of "Other" first: someone named that entity, so it should stay visible.
 */
export function foldKeys(
  seen: readonly string[],
  named: (key: string) => boolean,
): { keys: string[]; folded: boolean } {
  if (seen.length <= MAX_SERIES) return { keys: [...seen].sort(byName), folded: false };
  const mine = seen.filter(named);
  const kept = [
    ...smallest(mine, MAX_SERIES - 1),
    ...smallest(
      seen.filter((k) => !named(k)),
      MAX_SERIES - 1 - Math.min(mine.length, MAX_SERIES - 1),
    ),
  ];
  return { keys: [...kept.sort(byName), OTHER], folded: true };
}

/**
 * The entities a chart draws, in the order its colours are assigned: series values (sorted, the tail folded into
 * "Other"), the y columns, or the slice labels of a pie. Funnel stages and heatmaps have none. Applies `maxPoints`
 * itself, so callers may pass the whole table.
 */
export function chartEntities(
  config: ChartConfig,
  table: DataTable,
  entityColors: ColorMap | undefined,
  shared?: Shared,
): { keys: string[]; folded: boolean } {
  const rows = table.rows.length > config.maxPoints ? table.rows.slice(-config.maxPoints) : table.rows;
  switch (config.kind) {
    case 'funnel':
    case 'heatmap':
      return { keys: [], folded: false };
    case 'pie':
    case 'donut': {
      const { names, folded } = proportionItems(config, { ...table, rows });
      return { keys: names, folded };
    }
    case 'radar':
      return { keys: config.y, folded: false };
    default: {
      if (!config.series) return { keys: config.y, folded: false };
      const series = config.series;
      const distinct = () => distinctKeys(rows.map((r) => r[series] ?? null));
      return foldKeys(
        shared ? shared(`chart\0${series}\0${config.maxPoints}`, distinct) : distinct(),
        (k) => mappedColor(k, config.colors, entityColors) !== undefined,
      );
    }
  }
}

function emptyOption(theme: ChartTheme, message: string): Option {
  return {
    backgroundColor: 'transparent',
    title: {
      text: message,
      left: 'center',
      top: 'middle',
      textStyle: { color: theme.muted, fontSize: 13, fontWeight: 'normal' },
    },
  };
}

export function buildChartOption(
  config: ChartConfig,
  input: DataTable,
  theme: ChartTheme,
  opts: ChartBuildOptions = {},
): Option {
  if (input.rows.length === 0) return emptyOption(theme, 'No data');
  const missing = [config.x, ...config.y, ...(config.series ? [config.series] : [])].filter(
    (f) => !input.columns.some((c) => c.name === f),
  );
  if (missing.length) return emptyOption(theme, `Missing column: ${missing.join(', ')}`);

  const table: DataTable =
    input.rows.length > config.maxPoints ? { ...input, rows: input.rows.slice(-config.maxPoints) } : input;
  const xType = columnType(table, config.x);
  const base = baseOption(theme, opts);

  switch (config.kind) {
    case 'pie':
    case 'donut':
    case 'funnel':
      return proportionOption(config, table, theme, base, opts);
    case 'heatmap':
      return heatmapOption(config, table, theme, base);
    case 'radar':
      return radarOption(config, table, theme, base, opts);
    default:
      return cartesianOption(config, table, theme, base, xType, opts);
  }
}

function cartesianOption(
  config: ChartConfig,
  table: DataTable,
  theme: ChartTheme,
  base: Option,
  xType: string | undefined,
  opts: ChartBuildOptions,
): Option {
  const isTime = xType === 'time';
  const isScatter = config.kind === 'scatter';
  const valueX = isScatter && xType === 'number';
  const axisKind = isTime ? 'time' : valueX ? 'value' : 'category';
  const markType = config.kind === 'area' ? 'line' : config.kind;
  const categories =
    axisKind === 'category' ? [...new Set(table.rows.map((r) => String(r[config.x] ?? '')))] : null;
  // ECharts stacks a time axis by data index, not by time (dataStackHelper), so every series of a stack needs a point
  // at every time, in one order: otherwise a series that skips an hour puts its later segments on the wrong hour.
  // Scatter is never stacked (see s.stack below), so its points stay as the rows give them.
  const stackTimes =
    config.series && config.stacked && axisKind === 'time' && markType !== 'scatter'
      ? [
          ...new Set(table.rows.map((r) => r[config.x]).filter((x): x is number => typeof x === 'number')),
        ].sort((a, b) => a - b)
      : null;
  const selection = opts.selection ?? null;
  const bySeries = selection !== null && config.series !== undefined && selection.field === config.series;
  const byX = selection !== null && axisKind === 'category' && selection.field === config.x;
  const dimmedPoint = (category: string, v: Scalar) =>
    byX && category !== selection!.value ? { value: v, itemStyle: { opacity: DIMMED_OPACITY } } : v;

  type Series = { name: string; points: [Scalar, Scalar][] };
  const groups: Series[] = [];
  let folded = false;
  if (config.series) {
    const split = chartEntities(config, table, opts.entityColors);
    const keys = split.keys;
    folded = split.folded;
    const keySet = new Set(keys);
    const y = config.y[0]!;
    const byKey = new Map<string, Series>(keys.map((k) => [k, { name: k, points: [] }]));
    for (const row of table.rows) {
      const raw = row[config.series] === null ? '(empty)' : String(row[config.series]);
      const key = keySet.has(raw) ? raw : folded ? OTHER : raw;
      byKey.get(key)?.points.push([row[config.x] ?? null, row[y] ?? null]);
    }
    groups.push(...byKey.values());
  } else {
    for (const y of config.y) {
      groups.push({ name: y, points: table.rows.map((r) => [r[config.x] ?? null, r[y] ?? null]) });
    }
  }

  const multi = groups.length > 1;
  const colors = seriesColors(
    groups.map((g) => g.name),
    config.colors,
    theme,
    { entityColors: opts.entityColors, other: folded ? OTHER : undefined },
  );
  const labelled =
    config.showLabels ?? Boolean(opts.static && !multi && table.rows.length <= 12 && markType === 'bar');
  const series = groups.map((g, idx) => {
    const faded = bySeries && g.name !== selection!.value;
    const data =
      axisKind === 'category'
        ? // Align to the shared category list so split series line up.
          (() => {
            const map = new Map<string, Scalar>();
            for (const [x, y] of g.points) {
              const k = String(x ?? '');
              const prev = map.get(k);
              map.set(k, typeof prev === 'number' && typeof y === 'number' ? prev + y : y);
            }
            return categories!.map((c) => dimmedPoint(c, map.get(c) ?? null));
          })()
        : stackTimes
          ? (() => {
              const map = new Map<number, Scalar>();
              for (const [x, y] of g.points) {
                if (typeof x !== 'number') continue;
                const prev = map.get(x);
                map.set(x, typeof prev === 'number' && typeof y === 'number' ? prev + y : y);
              }
              return stackTimes.map((x): [number, Scalar] => [x, map.get(x) ?? null]);
            })()
          : g.points;
    // A point between two nulls draws no line, and above 40 rows no symbol either: it would vanish.
    const isolated =
      stackTimes !== null &&
      markType === 'line' &&
      (data as [number, Scalar][]).some(
        ([, v], i, all) =>
          v !== null && (all[i - 1]?.[1] ?? null) === null && (all[i + 1]?.[1] ?? null) === null,
      );
    const s: Option = {
      name: g.name,
      type: markType,
      data,
      showSymbol:
        markType === 'scatter' ||
        isolated ||
        (markType === 'line' &&
          // Only a category axis gives a click by x a name to set; a time axis keeps the usual rule.
          (table.rows.length <= 40 || (opts.clickable === 'x' && axisKind === 'category'))),
      symbolSize: markType === 'scatter' ? 8 : 6,
      emphasis: { focus: 'series' },
    };
    if (markType === 'line') {
      s.smooth = config.smooth;
      s.lineStyle = { width: 2, opacity: faded ? DIMMED_OPACITY : 1 };
      // Off by default in ECharts: without it only the symbols, which a long line hides, would take clicks.
      if (opts.clickable === 'series') s.triggerEvent = true;
      s.sampling = 'lttb';
      s.connectNulls = false;
      // Line and area share the series type, so switching an area to a line merges into it; null drops the fill.
      s.areaStyle =
        config.kind === 'area'
          ? { opacity: (multi && !config.stacked ? 0.12 : 0.2) * (faded ? DIMMED_OPACITY : 1) }
          : null;
    }
    if (markType === 'bar') {
      s.barMaxWidth = 36;
      s.barGap = '10%';
      s.itemStyle = {
        borderRadius: config.horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
        borderColor: theme.surface,
        borderWidth: 1,
      };
    }
    if (markType === 'scatter') s.itemStyle = { borderColor: theme.surface, borderWidth: 1 };
    // Off values are explicit: the web app merges an update of the same series into the old option, which would
    // keep a stack or value labels the author has since turned off.
    s.stack = config.stacked && markType !== 'scatter' ? 'total' : null;
    if (labelled) {
      s.label = {
        show: true,
        position: config.horizontal ? 'right' : 'top',
        color: theme.textSecondary,
        formatter: (p: { value: unknown }) => {
          const v = Array.isArray(p.value) ? p.value[1] : p.value;
          return typeof v === 'number' ? formatNumber(v, config.format) : '';
        },
      };
    } else {
      s.label = { show: false };
    }
    // Set per series rather than through `option.color`, so the colour belongs to the entity, not the rank.
    // Opacity is always explicit: the web app merges updates into the previous option, which would keep a dimming
    // after the selection is gone.
    const opacity = markType === 'scatter' ? 0.85 : 1;
    s.itemStyle = {
      ...(s.itemStyle as object),
      color: colors[idx],
      opacity: faded ? opacity * DIMMED_OPACITY : opacity,
    };
    return s;
  });

  const showLegend = config.showLegend ?? multi;
  const categoryAxis: Option = {
    type: axisKind,
    ...axisStyle(theme),
    splitLine: { show: false },
    ...(categories ? { data: categories } : {}),
    ...(isTime
      ? { axisLabel: { ...axisStyle(theme).axisLabel, formatter: timeLabels(table, config.x) } }
      : {}),
    // Without a gap the first and last labels sit on the grid's edges and half of each would fall outside the card;
    // aligned inward they stay whole.
    ...(axisKind === 'category' && markType !== 'bar'
      ? { axisLabel: { ...axisStyle(theme).axisLabel, alignMinLabel: 'left', alignMaxLabel: 'right' } }
      : {}),
    // ECharts reads a boolean boundaryGap only on a category axis; elsewhere it warns and ignores it.
    boundaryGap: axisKind === 'category' && markType === 'bar',
    // Fixed bounds keep a lat/lon scatter "map" from rescaling every time the data moves.
    ...(valueX ? { min: config.xMin, max: config.xMax } : {}),
  };
  const valueAxis: Option = {
    type: config.logScale ? 'log' : 'value',
    ...axisStyle(theme),
    min: config.yMin,
    max: config.yMax,
    scale: config.yMin === undefined && markType !== 'bar' && config.kind !== 'area',
    axisLabel: {
      color: theme.muted,
      formatter: (v: number) =>
        formatNumber(
          v,
          config.format
            ? { ...config.format, style: config.format.style === 'number' ? 'compact' : config.format.style }
            : { style: 'compact' },
        ),
    },
  };
  const horizontal = config.horizontal && markType === 'bar';
  const marks = referenceMarks(config, table, theme, horizontal);
  if (marks && series[0]) {
    series[0].markLine = marks.markLine;
    widenForLines(valueAxis, config, marks.values);
  }
  // containLabel reserves room for axis labels only. On horizontal bars the value labels sit right of the bars
  // and a reference line's label is centred on it at the top, so near the value axis end both would be cut off.
  let right = 16;
  if (horizontal && labelled) {
    const widest = Math.max(
      0,
      ...groups
        .flatMap((g) =>
          g.points.map(([, y]) => (typeof y === 'number' ? formatNumber(y, config.format) : '')),
        )
        .map((t) => t.length),
    );
    right = Math.max(right, textWidth(widest, 12) + 10);
  }
  if (horizontal && marks) right = Math.max(right, Math.ceil(textWidth(marks.longest, 11) / 2) + 6);
  return {
    ...base,
    // Explicit both ways: the web app merges a data update into the previous option, which would keep a stale true.
    ...(isTime ? { useUTC: utcDates(table, config.x) } : {}),
    tooltip: tooltip(theme, isScatter ? 'item' : 'axis', config),
    legend: showLegend
      ? {
          show: true,
          top: 0,
          type: 'scroll',
          icon: 'roundRect',
          itemWidth: 10,
          itemHeight: 10,
          textStyle: { color: theme.textSecondary },
        }
      : { show: false },
    grid: { left: 8, right, top: showLegend ? 32 : 16, bottom: 8, containLabel: true },
    xAxis: horizontal ? valueAxis : categoryAxis,
    yAxis: horizontal ? { ...categoryAxis, inverse: true } : valueAxis,
    series,
  };
}

const DAY_MS = 86_400_000;

/** Above this span ECharts steps a time axis by months or more, never by days. */
const DAY_STEPS_MS = 120 * DAY_MS;

/**
 * Label templates of a time axis: ECharts' defaults, except for the first day of a year on an axis of days or hours.
 * ECharts writes the year there whatever the axis steps by, so a week from 1 January read "2027 2 3"; the month reads
 * like the start of every other month. All units are listed because naming one turns off the bold upper level
 * ("primary") of the others, and always, because the web app merges an update into the old option.
 */
function timeLabels(table: DataTable, field: string): Record<string, string[]> {
  let min = Infinity;
  let max = -Infinity;
  for (const row of table.rows) {
    const v = row[field];
    if (typeof v !== 'number') continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const levels = (template: string) => [template, `{primary|${template}}`];
  return {
    year: levels(max - min <= DAY_STEPS_MS ? '{MMM}' : '{yyyy}'),
    month: levels('{MMM}'),
    day: levels('{d}'),
    hour: levels('{HH}:{mm}'),
    minute: levels('{HH}:{mm}'),
    second: levels('{HH}:{mm}:{ss}'),
    millisecond: levels('{HH}:{mm}:{ss} {SSS}'),
  };
}

/**
 * Whether every x value is a UTC midnight: day, week, month or year buckets, or bare dates, which the app reads as UTC.
 * ECharts puts time ticks at local midnights, which miss these by the viewer's offset: east of UTC the first date's
 * tick lands before the axis start and its label is lost, west of UTC the last one's. Such columns hold dates, not
 * instants, so they are laid out in UTC; timestamps within the day keep the viewer's local time.
 */
function utcDates(table: DataTable, field: string): boolean {
  let any = false;
  for (const row of table.rows) {
    const v = row[field];
    if (v === null || v === undefined) continue;
    if (typeof v !== 'number' || v % DAY_MS !== 0) return false;
    any = true;
  }
  return any;
}

const STAT_NAMES = { avg: 'Average', median: 'Median', min: 'Minimum', max: 'Maximum' } as const;

/**
 * A generous estimate of a label's width in px. The option is built without a canvas to measure text, and the
 * browser and the PNG renderer must reserve the same room, so a per-character width it is (digits and Latin text
 * in the UI font stay below 0.6 em).
 */
const textWidth = (chars: number, fontSize: number) => Math.ceil(chars * fontSize * 0.6);

/** Dashed benchmark lines on the value axis, drawn as a markLine on the first series. */
function referenceMarks(
  config: ChartConfig,
  table: DataTable,
  theme: ChartTheme,
  horizontal: boolean,
): { markLine: Option; values: number[]; longest: number } | null {
  if (!config.referenceLines?.length) return null;
  if (!(REFERENCE_LINE_KINDS as readonly string[]).includes(config.kind)) return null;
  const values: number[] = [];
  let longest = 0;
  const data = config.referenceLines.flatMap((line) => {
    const value = referenceLineValue(line, config, table);
    if (value === null) return [];
    values.push(value);
    const color = line.color ?? 'neutral';
    const name = line.label ?? (line.stat ? STAT_NAMES[line.stat] : '');
    const text = `${name ? `${name} · ` : ''}${formatNumber(value, config.format)}`;
    longest = Math.max(longest, text.length);
    return [
      {
        [horizontal ? 'xAxis' : 'yAxis']: value,
        lineStyle: { color: resolveColor(color, theme, 'mark'), type: 'dashed', width: 1.5 },
        label: {
          show: true,
          // A function, not a template string: a label like "{a}" must stay literal.
          formatter: () => text,
          color: resolveColor(color, theme, 'text'),
          fontSize: 11,
          // The markLine is drawn above the series, so a halo keeps its label readable where it crosses a line or bar.
          textBorderColor: theme.surface,
          textBorderWidth: 3,
          // Horizontal bars invert the category axis, so a vertical line starts at the top, clear of the axis labels.
          position: horizontal ? 'start' : 'insideEndTop',
        },
      },
    ];
  });
  if (!data.length) return null;
  return { markLine: { silent: true, symbol: 'none', animation: false, data }, values, longest };
}

/**
 * ECharts sizes the axis to the data only, so a benchmark outside the data range would be invisible. The bound is
 * moved just past the line, rounded to a step of the range; bounds the author fixed are left alone, and returning
 * undefined keeps ECharts' own rounding whenever the line is inside the data already.
 */
function widenForLines(axis: Option, config: ChartConfig, values: number[]) {
  if (config.logScale || !values.length) return;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const step = (e: { min: number; max: number }) => {
    const span = Math.max(e.max, hi) - Math.min(e.min, lo) || Math.abs(hi) || 1;
    return { span, unit: 10 ** Math.floor(Math.log10(span / 5)) };
  };
  if (config.yMin === undefined) {
    axis.min = (e: { min: number; max: number }) => {
      if (lo >= e.min) return undefined;
      const { span, unit } = step(e);
      return Math.floor((lo - span * 0.05) / unit) * unit;
    };
  }
  if (config.yMax === undefined) {
    axis.max = (e: { min: number; max: number }) => {
      if (hi <= e.max) return undefined;
      const { span, unit } = step(e);
      return Math.ceil((hi + span * 0.05) / unit) * unit;
    };
  }
}

/**
 * The slices of a pie, donut or funnel: totals per label, largest first and folded into "Other" past the limit
 * (funnel stages keep their order and are never folded). `folded` is true only for an "Other" the fold made, not
 * for a real label of that name.
 */
function proportionItems(
  config: ChartConfig,
  table: DataTable,
): { items: { name: string; value: number }[]; names: string[]; folded: boolean } {
  const y = config.y[0]!;
  const totals = new Map<string, number>();
  for (const row of table.rows) {
    const k = String(row[config.x] ?? '(empty)');
    const v = row[y];
    if (typeof v === 'number') totals.set(k, (totals.get(k) ?? 0) + v);
  }
  let items = [...totals.entries()].map(([name, value]) => ({ name, value }));
  if (config.kind !== 'funnel') {
    items.sort((a, b) => b.value - a.value);
    const limit = config.kind === 'pie' || config.kind === 'donut' ? 6 : MAX_SERIES;
    if (items.length > limit) {
      const rest = items.slice(limit - 1).reduce((s, i) => s + i.value, 0);
      items = [...items.slice(0, limit - 1), { name: OTHER, value: rest }];
    }
  }
  // Sorted by label: slices take their colour from the label, so this order decides which entity gets which.
  const names = items.map((i) => i.name).sort(byName);
  return { items, names, folded: items.some((i) => i.name === OTHER) && !totals.has(OTHER) };
}

function proportionOption(
  config: ChartConfig,
  table: DataTable,
  theme: ChartTheme,
  base: Option,
  opts: ChartBuildOptions,
): Option {
  const proportion = proportionItems(config, table);
  let items: { name: string; value: number; itemStyle?: { color?: string | undefined; opacity?: number } }[] =
    proportion.items;
  if (config.kind !== 'funnel') {
    // Slices stay sorted by value but take their colour from the label, so two slices whose values cross keep
    // their colours. The surface-coloured border keeps neighbours apart now that they are not adjacent slots.
    const { folded, names } = proportion;
    const colors = seriesColors(names, config.colors, theme, {
      entityColors: opts.entityColors,
      other: folded ? OTHER : undefined,
    });
    const colorOf = new Map(names.map((n, i) => [n, colors[i]!]));
    items = items.map((i) => ({ ...i, itemStyle: { color: colorOf.get(i.name) } }));
  }
  const selection = opts.selection && opts.selection.field === config.x ? opts.selection : null;
  // Explicit for every item, so a merged update clears a former dimming.
  items = items.map((i) => ({
    ...i,
    itemStyle: { ...i.itemStyle, opacity: selection && i.name !== selection.value ? DIMMED_OPACITY : 1 },
  }));
  const label = {
    show: true,
    color: theme.textSecondary,
    formatter: (p: { name: string; percent?: number; value: number }) =>
      config.kind === 'funnel'
        ? `${p.name}: ${formatNumber(p.value, config.format)}`
        : // Names live in the legend; labels carry only the share so they never clip in small cards.
          `${Math.round(p.percent ?? 0)}%`,
  };
  const series: Option =
    config.kind === 'funnel'
      ? {
          type: 'funnel',
          data: items,
          left: '10%',
          width: '80%',
          gap: 2,
          label: { ...label, position: 'inside', color: '#ffffff' },
          itemStyle: { borderColor: theme.surface, borderWidth: 2 },
          // Funnel stages are ordered, so they take the ordinal blue ramp.
          color: theme.mode === 'light' ? theme.sequential.slice(2).reverse() : theme.sequential.slice(0, 5),
        }
      : {
          type: 'pie',
          data: items,
          radius: config.kind === 'donut' ? ['44%', '68%'] : [0, '68%'],
          center: ['50%', '45%'],
          padAngle: 1,
          itemStyle: { borderColor: theme.surface, borderWidth: 2, borderRadius: 4 },
          label: { ...label, show: opts.static || items.length <= 6 },
          labelLine: { lineStyle: { color: theme.axis } },
        };
  return {
    ...base,
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: theme.surface,
      borderColor: theme.axis,
      textStyle: { color: theme.textPrimary },
      valueFormatter: (v: unknown) => (typeof v === 'number' ? formatNumber(v, config.format) : String(v)),
    },
    legend: {
      show: config.showLegend ?? config.kind !== 'funnel',
      bottom: 0,
      type: 'scroll',
      icon: 'roundRect',
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { color: theme.textSecondary },
    },
    series: [series],
  };
}

function heatmapOption(config: ChartConfig, table: DataTable, theme: ChartTheme, base: Option): Option {
  const yField = config.series;
  if (!yField) return emptyOption(theme, 'Heatmap needs a "series" column for the Y axis');
  const valueField = config.y[0]!;
  const xIsTime = columnType(table, config.x) === 'time';
  const label = (v: Scalar) => (xIsTime && typeof v === 'number' ? formatTime(v) : String(v ?? ''));
  const xs = [...new Set(table.rows.map((r) => label(r[config.x] ?? null)))];
  const ys = [...new Set(table.rows.map((r) => String(r[yField] ?? '')))];
  const data: [number, number, number][] = [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const row of table.rows) {
    const v = row[valueField];
    if (typeof v !== 'number') continue;
    data.push([xs.indexOf(label(row[config.x] ?? null)), ys.indexOf(String(row[yField] ?? '')), v]);
    min = Math.min(min, v);
    max = Math.max(max, v);
  }
  return {
    ...base,
    tooltip: {
      position: 'top',
      confine: true,
      backgroundColor: theme.surface,
      borderColor: theme.axis,
      textStyle: { color: theme.textPrimary },
    },
    grid: { left: 8, right: 16, top: 16, bottom: 48, containLabel: true },
    xAxis: { type: 'category', data: xs, ...axisStyle(theme), splitArea: { show: false } },
    yAxis: { type: 'category', data: ys, ...axisStyle(theme) },
    visualMap: {
      min: Number.isFinite(min) ? min : 0,
      max: Number.isFinite(max) ? max : 1,
      calculable: true,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemHeight: 120,
      inRange: { color: theme.mode === 'light' ? theme.sequential : [...theme.sequential].reverse() },
      textStyle: { color: theme.muted },
    },
    series: [
      {
        type: 'heatmap',
        data,
        itemStyle: { borderColor: theme.surface, borderWidth: 2, borderRadius: 2 },
        emphasis: { itemStyle: { borderColor: theme.textPrimary, borderWidth: 1 } },
      },
    ],
  };
}

function radarOption(
  config: ChartConfig,
  table: DataTable,
  theme: ChartTheme,
  base: Option,
  opts: ChartBuildOptions,
): Option {
  const rows = table.rows.slice(0, 24);
  const colors = seriesColors(chartEntities(config, table, opts.entityColors).keys, config.colors, theme, {
    entityColors: opts.entityColors,
  });
  const indicators = rows.map((r) => {
    const max = Math.max(...config.y.map((y) => (typeof r[y] === 'number' ? (r[y] as number) : 0)));
    return { name: String(r[config.x] ?? ''), max: max > 0 ? max * 1.15 : 1 };
  });
  const globalMax = Math.max(...indicators.map((i) => i.max));
  return {
    ...base,
    tooltip: {
      trigger: 'item',
      confine: true,
      backgroundColor: theme.surface,
      borderColor: theme.axis,
      textStyle: { color: theme.textPrimary },
    },
    legend: { show: config.y.length > 1, top: 0, textStyle: { color: theme.textSecondary } },
    radar: {
      indicator: indicators.map((i) => ({ ...i, max: globalMax })),
      axisName: { color: theme.muted },
      splitLine: { lineStyle: { color: theme.grid } },
      splitArea: { show: false },
      axisLine: { lineStyle: { color: theme.grid } },
    },
    series: [
      {
        type: 'radar',
        data: config.y.map((y, i) => ({
          name: y,
          value: rows.map((r) => (typeof r[y] === 'number' ? r[y] : 0)),
          itemStyle: { color: colors[i] },
          areaStyle: { opacity: 0.15 },
          lineStyle: { width: 2 },
        })),
      },
    ],
  };
}

export function buildGaugeOption(
  config: GaugeConfig,
  value: number | null,
  theme: ChartTheme,
  opts: ChartBuildOptions = {},
): Option {
  const range = config.max - config.min || 1;
  const bands = config.bands?.length
    ? config.bands.map((b) => [
        Math.min(Math.max((b.upTo - config.min) / range, 0), 1),
        resolveColor(b.color, theme, 'mark'),
      ])
    : [[1, theme.categorical[0]]];
  return {
    ...baseOption(theme, opts),
    series: [
      {
        type: 'gauge',
        min: config.min,
        max: config.max,
        startAngle: 210,
        endAngle: -30,
        radius: '92%',
        center: ['50%', '58%'],
        progress: {
          show: !config.bands?.length,
          width: 10,
          roundCap: true,
          itemStyle: { color: theme.categorical[0] },
        },
        axisLine: {
          roundCap: true,
          lineStyle: { width: 10, color: config.bands?.length ? bands : [[1, theme.grid]] },
        },
        pointer: {
          show: Boolean(config.bands?.length),
          length: '55%',
          width: 4,
          itemStyle: { color: theme.textSecondary },
        },
        anchor: { show: false },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
        title: { show: false },
        detail: {
          valueAnimation: true,
          offsetCenter: [0, '10%'],
          fontSize: 26,
          fontWeight: 600,
          color: theme.textPrimary,
          formatter: (v: number) => formatNumber(v, config.format),
        },
        data: [{ value: value ?? 0 }],
      },
    ],
  };
}
