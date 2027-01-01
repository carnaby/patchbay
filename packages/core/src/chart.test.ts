import { describe, expect, it, vi } from 'vitest';
import {
  buildChartOption,
  CHART_KINDS,
  ChartConfigSchema,
  distinctKeys,
  foldKeys,
  inferTable,
  MAX_SERIES,
  OTHER,
  THEMES,
} from './index.ts';

type Axis = { type: string; min?: number; max?: number };

describe('scatter axis bounds', () => {
  const quakes = inferTable([
    { longitude: 17.1, latitude: 48.1, region: 'Slovakia' },
    { longitude: 139.7, latitude: 35.7, region: 'Japan' },
    { longitude: -118.2, latitude: 34.1, region: 'California' },
  ]);

  it('applies xMin/xMax to a numeric x axis so a lat/lon map keeps its frame', () => {
    const config = ChartConfigSchema.parse({
      kind: 'scatter',
      x: 'longitude',
      y: ['latitude'],
      xMin: -180,
      xMax: 180,
      yMin: -90,
      yMax: 90,
    });
    const option = buildChartOption(config, quakes, THEMES.light) as { xAxis: Axis; yAxis: Axis };
    expect(option.xAxis).toMatchObject({ type: 'value', min: -180, max: 180 });
    expect(option.yAxis).toMatchObject({ type: 'value', min: -90, max: 90 });
  });

  it('leaves the x axis automatic without bounds', () => {
    const config = ChartConfigSchema.parse({ kind: 'scatter', x: 'longitude', y: ['latitude'] });
    const option = buildChartOption(config, quakes, THEMES.light) as { xAxis: Axis };
    expect(option.xAxis.min).toBeUndefined();
    expect(option.xAxis.max).toBeUndefined();
  });

  it('ignores x bounds on a category axis, where they would hide categories', () => {
    const config = ChartConfigSchema.parse({ kind: 'bar', x: 'region', y: ['latitude'], xMin: 0, xMax: 1 });
    const option = buildChartOption(config, quakes, THEMES.light) as { xAxis: Axis };
    expect(option.xAxis.type).toBe('category');
    expect(option.xAxis.min).toBeUndefined();
  });

  it('rejects non-numeric bounds in the strict schema', () => {
    expect(
      ChartConfigSchema.safeParse({ kind: 'scatter', x: 'longitude', y: ['latitude'], xMin: 'west' }).success,
    ).toBe(false);
  });
});

describe('labels near the value axis end', () => {
  const stations = inferTable([
    { station: 'Chopok', temp: 3.4 },
    { station: 'Poprad', temp: 9.8 },
    { station: 'Bratislava', temp: 14.9 },
  ]);
  type Built = {
    grid: { right: number };
    series: {
      label?: { textBorderColor?: string };
      markLine?: { data: { label: { textBorderColor: string } }[] };
    }[];
  };
  const build = (config: Record<string, unknown>, opts = { static: true }) =>
    buildChartOption(
      ChartConfigSchema.parse({ x: 'station', y: ['temp'], ...config }),
      stations,
      THEMES.dark,
      opts,
    ) as unknown as Built;

  it('reserves room right of horizontal bars for their value labels', () => {
    const option = build({ kind: 'bar', horizontal: true });
    // "14.9" at 12 px is about 29 px wide; the old fixed 16 px cut it to "14.".
    expect(option.grid.right).toBeGreaterThanOrEqual(36);
  });

  it('reserves half a reference-line label right of horizontal bars, where it is centred on its line', () => {
    const option = build(
      { kind: 'bar', horizontal: true, referenceLines: [{ stat: 'max', label: 'Warmest' }] },
      { static: false },
    );
    // "Warmest · 14.9": 14 characters at 11 px, half of it right of a line at the axis end.
    expect(option.grid.right).toBeGreaterThanOrEqual(Math.ceil((14 * 11 * 0.6) / 2));
  });

  it('gives reference-line labels a halo in the card colour, since they are drawn above the series', () => {
    const option = build({ kind: 'bar', horizontal: true, referenceLines: [{ stat: 'avg' }] });
    expect(option.series[0]!.markLine!.data[0]!.label.textBorderColor).toBe(THEMES.dark.surface);
    expect(build({ kind: 'bar', horizontal: true }).series[0]!.label?.textBorderColor).toBeUndefined();
  });

  it('leaves vertical bars and line charts as they were', () => {
    expect(build({ kind: 'bar' }).grid.right).toBe(16);
    expect(build({ kind: 'bar', referenceLines: [{ stat: 'max', label: 'Warmest' }] }).grid.right).toBe(16);
    expect(build({ kind: 'line', referenceLines: [{ value: 5 }] }).grid.right).toBe(16);
    expect(build({ kind: 'bar', horizontal: true }, { static: false }).grid.right).toBe(16);
  });
});

describe('x labels at the ends of a category axis without a gap', () => {
  const stations = inferTable([
    { station: 'Chopok', temp: 3.4 },
    { station: 'Poprad', temp: 9.8 },
    { station: 'Bratislava', temp: 14.9 },
  ]);
  type Label = { color?: string; hideOverlap?: boolean; alignMinLabel?: string; alignMaxLabel?: string };
  const label = (config: Record<string, unknown>, table = stations) =>
    (
      buildChartOption(
        ChartConfigSchema.parse({ x: 'station', y: ['temp'], ...config }),
        table,
        THEMES.light,
        {
          static: true,
        },
      ) as unknown as { xAxis: { axisLabel: Label }; yAxis: { axisLabel: Label } }
    ).xAxis.axisLabel;

  it('aligns the first and last label inward on line, area and scatter charts', () => {
    for (const kind of ['line', 'area', 'scatter']) {
      expect(label({ kind })).toMatchObject({
        alignMinLabel: 'left',
        alignMaxLabel: 'right',
        color: THEMES.light.muted,
        hideOverlap: true,
      });
    }
  });

  it('keeps centred labels on bars, vertical and horizontal', () => {
    expect(label({ kind: 'bar' }).alignMaxLabel).toBeUndefined();
    expect(label({ kind: 'bar' }).alignMinLabel).toBeUndefined();
    const horizontal = buildChartOption(
      ChartConfigSchema.parse({ kind: 'bar', x: 'station', y: ['temp'], horizontal: true }),
      stations,
      THEMES.light,
      { static: true },
    ) as unknown as { yAxis: { axisLabel: Label } };
    expect(horizontal.yAxis.axisLabel.alignMaxLabel).toBeUndefined();
    expect(horizontal.yAxis.axisLabel.alignMinLabel).toBeUndefined();
  });

  it('does not align the labels of time axes', () => {
    const dated = inferTable(
      [
        { at: Date.UTC(2026, 0, 1), temp: 1 },
        { at: Date.UTC(2026, 0, 2), temp: 2 },
      ],
      { types: { at: 'time' } },
    );
    const axis = label({ kind: 'line', x: 'at' }, dated);
    expect(axis).toMatchObject({ color: THEMES.light.muted, hideOverlap: true });
    expect(axis.alignMinLabel).toBeUndefined();
    expect(axis.alignMaxLabel).toBeUndefined();
  });
});

describe('time axis of dated buckets', () => {
  const DAY = 86_400_000;
  const days = (from: string, values: number[]) =>
    inferTable(
      values.map((quakes, i) => ({ day: new Date(Date.parse(from) + i * DAY).toISOString(), quakes })),
    );
  type Built = { useUTC?: boolean; xAxis: { type: string; boundaryGap?: unknown } };
  const build = (kind: string, table = days('2026-10-25', [41, 38, 52, 47, 35, 44]), x = 'day') =>
    buildChartOption(ChartConfigSchema.parse({ kind, x, y: ['quakes'] }), table, THEMES.light, {
      static: true,
    }) as unknown as Built;

  // Day buckets are UTC midnights. ECharts places time ticks at the viewer's local midnight, so east of UTC the
  // first bucket's tick fell before the axis start and its label went missing ("", 26, 27 …), and west of UTC the
  // last one did. In UTC every bucket's midnight is a tick, labelled "25" or "Nov" by ECharts' own time format.
  it('lays out a bar chart of daily buckets in UTC, so the first bucket keeps its label', () => {
    const option = build('bar');
    expect(option.xAxis.type).toBe('time');
    expect(option.useUTC).toBe(true);
  });

  it('does the same for a line of daily values', () => {
    expect(build('line').useUTC).toBe(true);
  });

  it('keeps local time for timestamps within the day, such as an hourly line', () => {
    const hourly = inferTable(
      Array.from({ length: 48 }, (_, i) => ({
        time: new Date(Date.parse('2026-10-31') + i * 3_600_000).toISOString(),
        quakes: i,
      })),
    );
    const option = build('line', hourly, 'time');
    expect(option.xAxis.type).toBe('time');
    expect(option.useUTC).toBe(false);
  });

  it('asks no category boundary gap of a time axis, where ECharts ignores it with a warning', () => {
    expect(build('bar').xAxis.boundaryGap).toBe(false);
  });
});

describe('value labels in snapshots', () => {
  const sales = inferTable([
    { region: 'North', units: 120 },
    { region: 'South', units: 95 },
    { region: 'West', units: 143 },
  ]);
  type Built = { series: { label?: { show: boolean } }[] };
  const labelled = (config: Record<string, unknown>, opts = { static: true }) =>
    Boolean(
      (
        buildChartOption(
          ChartConfigSchema.parse({ kind: 'bar', x: 'region', y: ['units'], ...config }),
          sales,
          THEMES.light,
          opts,
        ) as unknown as Built
      ).series[0]!.label?.show,
    );

  it('labels a few single-series bars in a snapshot when the author left showLabels unset', () => {
    expect(labelled({})).toBe(true);
    expect(labelled({}, { static: false })).toBe(false);
  });

  it('respects an explicit showLabels: false in a snapshot', () => {
    expect(labelled({ showLabels: false })).toBe(false);
  });

  it('shows labels everywhere when showLabels is true', () => {
    expect(labelled({ showLabels: true }, { static: false })).toBe(true);
  });
});

// The web app merges an update whose series keep their type and name into the previous option, so a key that is
// only left out when a setting is off would keep its old value on a live chart.
describe('settings turned off in a live chart', () => {
  const sales = inferTable([
    { month: 'Jan', revenue: 120, cost: 80 },
    { month: 'Feb', revenue: 95, cost: 70 },
  ]);
  type Built = { series: { label: { show: boolean }; stack: unknown; areaStyle?: unknown }[] };
  const build = (config: Record<string, unknown>, opts = {}) =>
    buildChartOption(
      ChartConfigSchema.parse({ x: 'month', y: ['revenue', 'cost'], ...config }),
      sales,
      THEMES.light,
      opts,
    ) as unknown as Built;

  it.each(['bar', 'line', 'area', 'scatter'])('switches %s value labels off explicitly', (kind) => {
    for (const s of build({ kind, showLabels: false }).series) expect(s.label).toEqual({ show: false });
    for (const s of build({ kind }).series) expect(s.label).toEqual({ show: false });
  });

  it('switches snapshot value labels off explicitly when showLabels is false', () => {
    const series = build({ kind: 'bar', y: ['revenue'], showLabels: false }, { static: true }).series;
    expect(series[0]!.label).toEqual({ show: false });
  });

  it.each(['bar', 'line', 'area'])('unstacks a %s chart explicitly', (kind) => {
    expect(build({ kind, stacked: true }).series.map((s) => s.stack)).toEqual(['total', 'total']);
    expect(build({ kind, stacked: false }).series.map((s) => s.stack)).toEqual([null, null]);
  });

  it('drops the fill explicitly when an area becomes a line, which keeps the series type', () => {
    expect(build({ kind: 'area' }).series[0]!.areaStyle).toMatchObject({ opacity: 0.12 });
    expect(build({ kind: 'line' }).series[0]!.areaStyle).toBeNull();
  });
});

describe('tooltips', () => {
  const sales = inferTable([
    { region: 'North', month: 'Jan', revenue: 120, cost: 80 },
    { region: 'South', month: 'Feb', revenue: 95, cost: 70 },
    { region: 'East', month: 'Mar', revenue: 140, cost: 90 },
  ]);

  // The web app isolates each chart's stacking context, so the header and dialogs stay above its tooltip; a tooltip
  // that left the chart would be cut off by the widget frame or drawn under the widget beside it.
  it.each(CHART_KINDS)('keeps the %s tooltip inside the chart', (kind) => {
    const config = ChartConfigSchema.parse({
      kind,
      x: kind === 'heatmap' ? 'month' : 'region',
      y: kind === 'heatmap' ? ['revenue'] : ['revenue', 'cost'].slice(0, kind === 'radar' ? 2 : 1),
      ...(kind === 'heatmap' ? { series: 'region' } : {}),
    });
    const option = buildChartOption(config, sales, THEMES.light) as { tooltip?: { confine?: boolean } };
    expect(option.tooltip?.confine).toBe(true);
  });
});

describe('stacked long-format series on a time axis', () => {
  // ECharts stacks a time axis by data index, not by time: a series without a row at some hour would put every
  // later segment on the wrong hour.
  const t = ['2026-11-11T00:00:00Z', '2026-11-11T01:00:00Z', '2026-11-11T02:00:00Z'];
  const ms = t.map((x) => Date.parse(x));
  const rows = [
    { hour: t[2], type: 'feature', n: 3 },
    { hour: t[0], type: 'bug', n: 2 },
    { hour: t[0], type: 'feature', n: 3 },
    { hour: t[1], type: 'feature', n: 3 },
    { hour: t[2], type: 'bug', n: 2 },
  ];
  type Built = { xAxis: { type: string }; series: { name: string; data: unknown[] }[] };
  const build = (config: Record<string, unknown>, data = rows) =>
    buildChartOption(
      ChartConfigSchema.parse({ x: 'hour', y: ['n'], series: 'type', ...config }),
      inferTable(data),
      THEMES.light,
    ) as unknown as Built;

  it.each(['bar', 'line', 'area'])(
    'gives every series of a stacked %s chart one point per hour, in time order, null where it has no row',
    (kind) => {
      const option = build({ kind, stacked: true });
      expect(option.xAxis.type).toBe('time');
      expect(option.series.map((s) => [s.name, s.data])).toEqual([
        [
          'bug',
          [
            [ms[0], 2],
            [ms[1], null],
            [ms[2], 2],
          ],
        ],
        [
          'feature',
          [
            [ms[0], 3],
            [ms[1], 3],
            [ms[2], 3],
          ],
        ],
      ]);
    },
  );

  it('adds up rows of one series at the same time, as a category axis does', () => {
    const twice = [...rows, { hour: t[1], type: 'feature', n: 4 }];
    expect(build({ kind: 'bar', stacked: true }, twice).series[1]!.data).toEqual([
      [ms[0], 3],
      [ms[1], 7],
      [ms[2], 3],
    ]);
  });

  it('leaves the points of an unstacked chart as the rows give them', () => {
    expect(build({ kind: 'line', stacked: false }).series[0]!.data).toEqual([
      [ms[0], 2],
      [ms[2], 2],
    ]);
  });

  it('keeps the points of a scatter flagged as stacked, which is never stacked', () => {
    const same = [
      { hour: t[0], type: 'a', n: 1 },
      { hour: t[0], type: 'a', n: 5 },
    ];
    expect(build({ kind: 'scatter', stacked: true }, same).series[0]!.data).toEqual([
      [ms[0], 1],
      [ms[0], 5],
    ]);
  });

  it('shows symbols on a stacked line whose points all sit between gaps, however many rows', () => {
    // Two series that never share an hour: after alignment every point is isolated, and a long line hides symbols.
    const many = Array.from({ length: 60 }, (_, i) => ({
      hour: new Date(ms[0]! + i * 3_600_000).toISOString(),
      type: i % 2 === 0 ? 'a' : 'b',
      n: 1,
    }));
    const option = build({ kind: 'line', stacked: true }, many) as unknown as {
      series: { showSymbol: boolean }[];
    };
    expect(option.series.map((s) => s.showSymbol)).toEqual([true, true]);
  });
});

describe('foldKeys', () => {
  /** What it did before it stopped sorting every value: the reference the fast version has to equal. */
  function fullSort(values: (string | number | null)[], named: (key: string) => boolean) {
    const order = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });
    const seen: string[] = [];
    const set = new Set<string>();
    for (const v of values) {
      const k = v === null ? '(empty)' : String(v);
      if (!set.has(k)) {
        set.add(k);
        seen.push(k);
      }
    }
    seen.sort(order);
    if (seen.length <= MAX_SERIES) return { keys: seen, folded: false };
    const kept = [...seen.filter(named), ...seen.filter((k) => !named(k))].slice(0, MAX_SERIES - 1);
    return { keys: [...kept.sort(order), OTHER], folded: true };
  }

  it('equals the full sort, ties under numeric collation and named keys included', () => {
    // Small seeded generator: the same inputs on every run.
    let seed = 12_345;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    // "1", "01" and "001" compare equal; so do the numbers 7 and "07".
    const pool = [
      '1',
      '01',
      '001',
      '2',
      '02',
      '10',
      '010',
      'a',
      'A',
      'a1',
      'a01',
      'b',
      'B',
      '(empty)',
      'Other',
    ];
    for (let round = 0; round < 300; round++) {
      const size = 1 + random(40);
      const values = Array.from({ length: size }, (): string | number | null => {
        const pick = random(10);
        if (pick === 0) return null;
        if (pick === 1) return random(12);
        if (pick < 4) return `s${random(30)}`;
        return pool[random(pool.length)]!;
      });
      const namedSet = new Set(Array.from({ length: random(12) }, () => String(pool[random(pool.length)])));
      for (let n = 0; n < 6; n++) namedSet.add(`s${random(30)}`);
      const named = (k: string) => namedSet.has(k);
      expect(foldKeys(distinctKeys(values), named), `round ${round}`).toEqual(fullSort(values, named));
      expect(
        foldKeys(distinctKeys(values), () => false),
        `round ${round} unnamed`,
      ).toEqual(fullSort(values, () => false));
    }
  });

  it('equals the full sort on ascending, descending and shuffled inputs of every small length', () => {
    let seed = 777;
    const random = (n: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    // Lengths 1 to 70 cover 8, 9, 10 and every multiple of any step the scattered visit may use; 128, 1,000 and
    // 1,024 add the powers of two and a round number. Values repeat names like "1" and "01" that compare equal.
    const lengths = [...Array.from({ length: 70 }, (_, i) => i + 1), 128, 1_000, 1_024];
    for (const n of lengths) {
      const ascending = Array.from(
        { length: n },
        (_, i) => `v${String(Math.floor(i / 2)).padStart(i % 3 ? 1 : 3, '0')}`,
      );
      const descending = [...ascending].reverse();
      const shuffled = [...ascending];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      for (const [label, values] of [
        ['ascending', ascending],
        ['descending', descending],
        ['shuffled', shuffled],
      ] as const) {
        const named = (k: string) => k.endsWith('7');
        expect(
          foldKeys(distinctKeys(values), () => false),
          `${label} ${n}`,
        ).toEqual(fullSort(values, () => false));
        expect(foldKeys(distinctKeys(values), named), `${label} ${n} named`).toEqual(fullSort(values, named));
      }
    }
  });

  it('compares each value about once, whatever order the rows come in', () => {
    // Newest first is a common order; inserting nearly every value into the list of seven cost about 8 comparisons each.
    const values = Array.from({ length: 10_000 }, (_, i) => `name-${String(10_000 - i).padStart(5, '0')}`);
    let calls = 0;
    const original = Object.getOwnPropertyDescriptor(Intl.Collator.prototype, 'compare')!.get!;
    const spy = vi.spyOn(Intl.Collator.prototype, 'compare', 'get').mockImplementation(function (
      this: Intl.Collator,
    ) {
      const compare = original.call(this);
      return (a: string, b: string) => {
        calls++;
        return compare(a, b);
      };
    });
    try {
      expect(foldKeys(distinctKeys(values), () => false).keys).toEqual([
        ...Array.from({ length: 7 }, (_, i) => `name-0000${i + 1}`),
        OTHER,
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBeLessThan(15_000);
  });

  it('does not sort every value with localeCompare', () => {
    const values = Array.from({ length: 5_000 }, (_, i) => `name-${(i * 7919) % 100_003}`);
    const spy = vi.spyOn(String.prototype, 'localeCompare');
    try {
      const { keys } = foldKeys(distinctKeys(values), () => false);
      expect(spy).not.toHaveBeenCalled();
      expect(keys).toHaveLength(MAX_SERIES);
    } finally {
      spy.mockRestore();
    }
  });
});
