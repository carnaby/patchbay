import { describe, expect, it, vi } from 'vitest';
import {
  applyOps,
  assignEntityColors,
  buildChartOption,
  type ColorMap,
  colourMismatches,
  DashboardDocSchema,
  type DatasetResult,
  drawnColors,
  inferTable,
  MAX_COLOR_ENTRIES,
  reviewEntityColors,
  THEMES,
  WidgetSchema,
} from './index.ts';
import { buildMapOption } from './map.ts';

type Item = { name?: string; itemStyle?: { color?: string } };
type Spec = {
  label: string;
  widget: ReturnType<typeof WidgetSchema.parse>;
  table: ReturnType<typeof inferTable>;
};

const chartWidget = (id: string, config: Record<string, unknown>) =>
  WidgetSchema.parse({ id, type: 'chart', datasetId: 'd', config });
const mapWidget = (id: string, config: Record<string, unknown>) =>
  WidgetSchema.parse({ id, type: 'map', datasetId: 'd', config });

const days = ['mon', 'tue', 'wed'];
const regions = ['north', 'south', 'east'];
const seriesTable = inferTable(
  days.flatMap((day, d) => regions.map((region, r) => ({ day, region, a: d + r, b: d * r + 1 }))),
);
const manyTable = inferTable(
  days.flatMap((day, d) =>
    Array.from({ length: 10 }, (_, i) => ({ day, name: `s${i}`, a: d + i, lat: i, lon: i })),
  ),
);
const pieTable = inferTable(Array.from({ length: 9 }, (_, i) => ({ label: `slice ${i}`, a: 100 - i })));
const mapTable = inferTable(
  regions.flatMap((region, r) => [
    { region, lat: 10 + r, lon: 20 + r, a: 1 },
    { region, lat: 11 + r, lon: 21 + r, a: 2 },
  ]),
);

const specs: Spec[] = [
  {
    label: 'line with series',
    widget: chartWidget('line', { kind: 'line', x: 'day', y: ['a'], series: 'region' }),
    table: seriesTable,
  },
  {
    label: 'stacked bar with series',
    widget: chartWidget('bar', { kind: 'bar', x: 'day', y: ['a'], series: 'region', stacked: true }),
    table: seriesTable,
  },
  {
    label: 'scatter with two y',
    widget: chartWidget('scatter', { kind: 'scatter', x: 'day', y: ['a', 'b'] }),
    table: seriesTable,
  },
  {
    label: 'radar with two y',
    widget: chartWidget('radar', { kind: 'radar', x: 'day', y: ['a', 'b'] }),
    table: seriesTable,
  },
  {
    label: 'pie with nine slices',
    widget: chartWidget('pie', { kind: 'pie', x: 'label', y: ['a'] }),
    table: pieTable,
  },
  {
    label: 'line with ten series',
    widget: chartWidget('ten', { kind: 'line', x: 'day', y: ['a'], series: 'name' }),
    table: manyTable,
  },
  {
    label: 'map with series',
    widget: mapWidget('map', { lat: 'lat', lon: 'lon', series: 'region' }),
    table: mapTable,
  },
  {
    label: 'donut',
    widget: chartWidget('donut', { kind: 'donut', x: 'label', y: ['a'] }),
    table: pieTable,
  },
  {
    label: 'map with ten series (folded)',
    widget: mapWidget('manymap', { lat: 'lat', lon: 'lon', series: 'name' }),
    table: manyTable,
  },
  {
    label: 'pie with a real "Other" label',
    widget: chartWidget('otherpie', { kind: 'pie', x: 'label', y: ['a'] }),
    table: inferTable([
      { label: 'Other', a: 5 },
      { label: 'north', a: 4 },
      { label: 'south', a: 3 },
    ]),
  },
];

/** Name and colour of everything the built option draws, read the way a browser or the PNG renderer would. */
function fromOption(spec: Spec, entityColors: ColorMap | undefined): Record<string, string> {
  const { widget, table } = spec;
  const theme = THEMES.light;
  const out: Record<string, string> = {};
  if (widget.type === 'map') {
    const option = buildMapOption(widget.config, table, theme, { entityColors });
    for (const s of option.series as { id: string; name?: string; itemStyle?: { color?: string } }[]) {
      if (s.id.startsWith('points:')) out[s.name!] = s.itemStyle!.color!;
    }
  } else if (widget.type === 'chart') {
    const option = buildChartOption(widget.config, table, theme, { entityColors });
    const [first] = option.series as {
      type: string;
      data: Item[];
      name?: string;
      itemStyle?: { color?: string };
    }[];
    if (first!.type === 'pie' || first!.type === 'radar') {
      for (const d of first!.data) out[d.name!] = d.itemStyle!.color!;
    } else {
      for (const s of option.series as (typeof first)[]) out[s!.name!] = s!.itemStyle!.color!;
    }
  }
  delete out.Other;
  return out;
}

describe('drawnColors', () => {
  for (const spec of specs) {
    const plain = fromOption(spec, undefined);
    const one = Object.keys(plain)[0]!;
    for (const entityColors of [undefined, { [one]: 'accent-5' }] as (ColorMap | undefined)[]) {
      it(`matches the colours in the built option: ${spec.label}${entityColors ? ' with a mapped entity' : ''}`, () => {
        const fromBuilt = fromOption(spec, entityColors);
        expect(Object.keys(fromBuilt).length).toBeGreaterThan(1);
        expect(Object.fromEntries(drawnColors(spec.widget, spec.table, entityColors, THEMES.light))).toEqual(
          fromBuilt,
        );
      });
    }
  }

  it('has no entities where a colour means something else', () => {
    const others = [
      WidgetSchema.parse({ id: 'k', type: 'kpi', datasetId: 'd', config: { field: 'a' } }),
      WidgetSchema.parse({ id: 'g', type: 'gauge', datasetId: 'd', config: { field: 'a', min: 0, max: 10 } }),
      WidgetSchema.parse({ id: 't', type: 'table', datasetId: 'd', config: {} }),
      WidgetSchema.parse({
        id: 's',
        type: 'status',
        datasetId: 'd',
        config: { entity: 'region', status: 'day' },
      }),
      chartWidget('heat', { kind: 'heatmap', x: 'day', y: ['a'], series: 'region' }),
      chartWidget('funnel', { kind: 'funnel', x: 'day', y: ['a'] }),
      mapWidget('plain', { lat: 'lat', lon: 'lon' }),
      chartWidget('lone', { kind: 'line', x: 'day', y: ['a'] }),
      // Radar ignores `series`, which the editor keeps when a split line chart is switched to radar.
      chartWidget('radar-series', { kind: 'radar', x: 'day', y: ['a'], series: 'region' }),
    ];
    for (const w of others) expect(drawnColors(w, seriesTable, undefined, THEMES.light).size, w.id).toBe(0);
  });

  it('leaves out "Other" and "(empty)"', () => {
    const rows = days.flatMap((day) => [
      ...Array.from({ length: 10 }, (_, i) => ({ day, name: `s${i}`, a: i })),
      { day, name: null, a: 1 },
    ]);
    const widget = chartWidget('w', { kind: 'line', x: 'day', y: ['a'], series: 'name' });
    const keys = [...drawnColors(widget, inferTable(rows), undefined, THEMES.light).keys()];
    expect(keys.length).toBeGreaterThan(1);
    expect(keys).not.toContain('Other');
    expect(keys).not.toContain('(empty)');
  });

  it('leaves out a series value "Other" that nothing folded', () => {
    const rows = days.flatMap((day) => ['Other', 'north', 'south'].map((region) => ({ day, region, a: 1 })));
    const widget = chartWidget('w', { kind: 'line', x: 'day', y: ['a'], series: 'region' });
    const keys = [...drawnColors(widget, inferTable(rows), undefined, THEMES.light).keys()].sort();
    expect(keys).toEqual(['north', 'south']);
  });

  it('draws nothing from an empty table or a missing column', () => {
    const line = chartWidget('l', { kind: 'line', x: 'day', y: ['a'], series: 'region' });
    const map = mapWidget('m', { lat: 'lat', lon: 'lon', series: 'region' });
    for (const w of [line, map]) {
      expect(drawnColors(w, inferTable([]), undefined, THEMES.light).size, w.id).toBe(0);
    }
    const without = inferTable([{ day: 'mon', a: 1, lat: 1, lon: 1 }]);
    for (const w of [line, map]) {
      expect(drawnColors(w, without, undefined, THEMES.light).size, w.id).toBe(0);
    }
  });

  it('looks only at the rows the widget draws', () => {
    const rows = [
      { day: 'mon', region: 'old', a: 1 },
      ...Array.from({ length: 10 }, (_, i) => ({ day: 'tue', region: i % 2 ? 'x' : 'y', a: i })),
    ];
    const widget = chartWidget('w', { kind: 'line', x: 'day', y: ['a'], series: 'region', maxPoints: 10 });
    expect([...drawnColors(widget, inferTable(rows), undefined, THEMES.light).keys()].sort()).toEqual([
      'x',
      'y',
    ]);
  });
});

type Data = unknown[] | null | 'error';
type Spot = { id: string; type?: 'chart' | 'map'; config: Record<string, unknown> };

/** A dashboard with one dataset per key of `data` (null: no result yet, 'error': failed without rows). */
function dash(widgets: Spot[], data: Record<string, Data>, colors?: ColorMap) {
  const doc = DashboardDocSchema.parse({
    schemaVersion: 1,
    title: 't',
    datasets: Object.keys(data).map((id) => ({
      id,
      name: id,
      source: { kind: 'inline', rows: [] },
      transforms: [],
    })),
    widgets: widgets.map((w) => ({ id: w.id, type: w.type ?? 'chart', datasetId: w.id, config: w.config })),
    colors,
  });
  const results = new Map<string, DatasetResult>();
  for (const [id, rows] of Object.entries(data)) {
    if (rows === null) continue;
    results.set(id, {
      datasetId: id,
      table: inferTable(rows === 'error' ? [] : rows),
      fetchedAt: '2026-12-12T00:00:00Z',
      hash: id,
      truncated: false,
      ...(rows === 'error' ? { error: 'boom' } : {}),
    });
  }
  return { doc, results };
}

const rowsOf = (entities: unknown[]) =>
  ['mon', 'tue'].flatMap((day) => entities.map((country, i) => ({ day, country, n: i + 1, lat: i, lon: i })));

/** One line chart with `series: 'country'` per entity set, each on its own dataset. */
function lines(sets: unknown[][], colors?: ColorMap, own: (ColorMap | string[] | undefined)[] = []) {
  const data: Record<string, Data> = {};
  const widgets = sets.map((set, i): Spot => {
    data[`w${i}`] = rowsOf(set);
    return {
      id: `w${i}`,
      config: { kind: 'line', x: 'day', y: ['n'], series: 'country', ...(own[i] ? { colors: own[i] } : {}) },
    };
  });
  return dash(widgets, data, colors);
}

describe('assignEntityColors and colourMismatches', () => {
  const trio = [
    ['Germany', 'Poland', 'Slovakia'],
    ['Poland', 'Slovakia'],
  ];

  it('gives shared entities one colour in every widget', () => {
    const { doc, results } = lines(trio);
    expect(colourMismatches(doc, results)).toEqual(['Poland', 'Slovakia']);
    const r = assignEntityColors(doc, results);
    expect(r).toEqual({
      colors: { Poland: 'accent-1', Slovakia: 'accent-2' },
      shared: 2,
      added: ['Poland', 'Slovakia'],
      conflicts: [],
      left: [],
    });
    const next = applyOps(doc, [{ op: 'setMeta', colors: r.colors }]).doc;
    expect(colourMismatches(next, results)).toEqual([]);
    // A second run has nothing to add.
    expect(assignEntityColors(next, results)).toMatchObject({ shared: 2, added: [], colors: r.colors });
  });

  it('keeps existing colours and their slots', () => {
    const { doc, results } = lines(trio, { Germany: 'accent-1', Poland: '#eb6834' });
    // #eb6834 is slot 2 in the light theme.
    expect(assignEntityColors(doc, results).colors).toEqual({
      Germany: 'accent-1',
      Poland: '#eb6834',
      Slovakia: 'accent-3',
    });
  });

  it('returns the existing map untouched when nothing is added', () => {
    const { doc, results } = lines([['a'], ['b']], { x: 'accent-4' });
    expect(assignEntityColors(doc, results)).toEqual({
      colors: { x: 'accent-4' },
      shared: 0,
      added: [],
      conflicts: [],
      left: [],
    });
    const bare = lines([['a'], ['b']]);
    expect(assignEntityColors(bare.doc, bare.results).colors).toEqual({});
  });

  it('takes a colour widgets already name', () => {
    const { doc, results } = lines(trio, undefined, [{ Slovakia: 'accent-6' }, undefined]);
    expect(assignEntityColors(doc, results).colors).toEqual({ Poland: 'accent-1', Slovakia: 'accent-6' });
  });

  it('leaves a disagreement to the author', () => {
    const { doc, results } = lines(trio, undefined, [{ Slovakia: 'accent-6' }, { Slovakia: 'accent-7' }]);
    const r = assignEntityColors(doc, results);
    expect(r.conflicts).toEqual(['Slovakia']);
    expect(r.colors).toEqual({ Poland: 'accent-1' });
    expect(r.colors).not.toHaveProperty('Slovakia');
  });

  it('treats the same colour in different letter case as agreement', () => {
    const { doc, results } = lines(trio, undefined, [{ Slovakia: '#EB6834' }, { Slovakia: '#eb6834' }]);
    const r = assignEntityColors(doc, results);
    expect(r.conflicts).toEqual([]);
    expect(r.colors.Slovakia?.toLowerCase()).toBe('#eb6834');
  });

  it('prefers entities in more widgets when the palette runs out', () => {
    const letters = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const pairs = [0, 2, 4, 6, 8].map((i) => letters.slice(i, i + 2));
    const { doc, results } = lines([...pairs, ...pairs, ['I', 'J']]);
    const r = assignEntityColors(doc, results);
    expect(r.added).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'I', 'J']);
    expect(r.colors.I).toBe('accent-7');
    expect(r.left).toEqual(['G', 'H']);
    expect(r.shared).toBe(10);
  });

  it('skips names the map cannot hold', () => {
    const odd = ['', 'x'.repeat(201), '__proto__', 'Poland'];
    const { doc, results } = lines([odd, odd]);
    const r = assignEntityColors(doc, results);
    expect(r.added).toEqual(['Poland']);
    expect(r.shared).toBe(1);
    expect(Object.getPrototypeOf(r.colors)).toBe(Object.prototype);
    expect(() => applyOps(doc, [{ op: 'setMeta', colors: r.colors }])).not.toThrow();
    // Shifted by an extra entity, every name changes colour; only the ones the map can hold are reported.
    const long = 'x'.repeat(201);
    const shifted = lines([
      ['Poland', long, '__proto__'],
      ['A', 'Poland', long, '__proto__'],
    ]);
    expect(colourMismatches(shifted.doc, shifted.results)).toEqual(['Poland']);
  });

  it('never gives two entities of one widget the same colour', () => {
    const named = lines([['Germany', 'Poland'], ['Poland']], undefined, [{ Germany: 'accent-1' }, undefined]);
    expect(assignEntityColors(named.doc, named.results).colors).toEqual({ Poland: 'accent-2' });
    const clash = lines(
      [
        ['Poland', 'Slovakia'],
        ['Poland', 'Slovakia'],
      ],
      undefined,
      [{ Slovakia: 'accent-1' }, { Slovakia: 'accent-2' }],
    );
    const r = assignEntityColors(clash.doc, clash.results);
    expect(r.conflicts).toEqual(['Slovakia']);
    expect(r.colors).toEqual({ Poland: 'accent-3' });
  });

  it('leaves a colour that belongs to another entity to the author', () => {
    const inDoc = lines([['Poland'], ['Poland']], { Germany: 'accent-1' }, [
      { Poland: 'accent-1' },
      undefined,
    ]);
    expect(assignEntityColors(inDoc.doc, inDoc.results).conflicts).toEqual(['Poland']);
    const both = lines(
      [
        ['Poland', 'Slovakia'],
        ['Poland', 'Slovakia'],
      ],
      undefined,
      [{ Poland: 'accent-6' }, { Slovakia: 'accent-6' }],
    );
    const r = assignEntityColors(both.doc, both.results);
    expect(r.conflicts).toEqual(['Poland', 'Slovakia']);
    expect(r.added).toEqual([]);
  });

  it('compares colours without regard to letter case of hex', () => {
    // #eb6834 is accent-2 in the light theme.
    const token = lines([['Poland'], ['Poland']], { Germany: 'accent-2' }, [
      { Poland: '#EB6834' },
      undefined,
    ]);
    expect(assignEntityColors(token.doc, token.results).conflicts).toEqual(['Poland']);
    const hex = lines([['Poland'], ['Poland']], { Germany: '#abcdef' }, [{ Poland: '#ABCDEF' }, undefined]);
    expect(assignEntityColors(hex.doc, hex.results).conflicts).toEqual(['Poland']);
    const same = lines([['Poland'], ['Poland']], undefined, [{ Poland: '#EB6834' }, { Poland: '#eb6834' }]);
    expect(colourMismatches(same.doc, same.results)).toEqual([]);
  });

  it('counts a dark-palette hex as taking its slot', () => {
    // #3987e5 is slot 1 and #d95926 slot 2, in the dark theme only.
    const { doc, results } = lines(
      [
        ['Poland', 'Slovakia', 'Y'],
        ['Poland', 'Slovakia'],
      ],
      { X: '#3987e5' },
      [{ Y: '#d95926' }, undefined],
    );
    expect(assignEntityColors(doc, results).colors).toEqual({
      X: '#3987e5',
      Poland: 'accent-3',
      Slovakia: 'accent-4',
    });
  });

  it('stays within the map size', () => {
    const existing = Object.fromEntries(
      Array.from({ length: MAX_COLOR_ENTRIES - 1 }, (_, i) => [`e${i}`, 'neutral' as const]),
    );
    const { doc, results } = lines(
      [
        ['a', 'b'],
        ['a', 'b'],
      ],
      existing,
    );
    const r = assignEntityColors(doc, results);
    expect(r.added).toHaveLength(1);
    expect(r.left).toHaveLength(1);
    expect(Object.keys(r.colors)).toHaveLength(MAX_COLOR_ENTRIES);
  });

  it('treats 2026 and "2026" as one entity', () => {
    const { doc, results } = lines([
      [2026, 2027],
      ['2026', 'x'],
    ]);
    expect(assignEntityColors(doc, results).added).toEqual(['2026']);
  });

  it('counts charts and maps alike', () => {
    const rows = rowsOf(['Poland', 'Slovakia']);
    const { doc, results } = dash(
      [
        { id: 'pie', config: { kind: 'pie', x: 'country', y: ['n'] } },
        { id: 'map', type: 'map', config: { lat: 'lat', lon: 'lon', series: 'country' } },
      ],
      { pie: rows, map: rows },
    );
    expect(assignEntityColors(doc, results).added).toEqual(['Poland', 'Slovakia']);
  });

  it("does not report a widget's own colour as a disagreement", () => {
    const set = ['Poland'];
    const { doc, results } = lines([set, set], { Poland: 'accent-1' }, [{ Poland: 'negative' }, undefined]);
    expect(colourMismatches(doc, results)).toEqual([]);
  });

  it('ignores widgets without data', () => {
    const rows = rowsOf(['Poland', 'Slovakia']);
    const { doc, results } = dash(
      [
        { id: 'a', config: { kind: 'line', x: 'day', y: ['n'], series: 'country' } },
        { id: 'b', config: { kind: 'line', x: 'day', y: ['n'], series: 'country' } },
        { id: 'missing', config: { kind: 'line', x: 'day', y: ['n'], series: 'country' } },
        { id: 'failed', config: { kind: 'line', x: 'day', y: ['n'], series: 'country' } },
      ],
      { a: rows, b: rows, missing: null, failed: 'error' },
    );
    expect(assignEntityColors(doc, results)).toMatchObject({ shared: 2, added: ['Poland', 'Slovakia'] });
    expect(colourMismatches(doc, results)).toEqual([]);
  });

  describe('colour lists', () => {
    const measures = (lists: (string[] | undefined)[], colors?: ColorMap) =>
      dash(
        lists.map((list, i) => ({
          id: `m${i}`,
          config: { kind: 'line', x: 'day', y: ['revenue', 'cost'], ...(list ? { colors: list } : {}) },
        })),
        Object.fromEntries(lists.map((_, i) => [`m${i}`, [{ day: 'mon', revenue: 3, cost: 2 }]])),
        colors,
      );
    const drawn = (d: ReturnType<typeof measures>, i: number) =>
      Object.fromEntries(
        drawnColors(d.doc.widgets[i]!, d.results.get(`m${i}`)!.table, d.doc.colors, THEMES.light),
      );

    it('keeps the colours two agreeing lists name, so nothing looks different', () => {
      const d = measures([
        ['positive', 'negative'],
        ['positive', 'negative'],
      ]);
      const before = [drawn(d, 0), drawn(d, 1)];
      const r = assignEntityColors(d.doc, d.results);
      expect(r).toMatchObject({ added: ['cost', 'revenue'], conflicts: [], left: [] });
      expect(r.colors).toEqual({ revenue: 'positive', cost: 'negative' });
      const next = applyOps(d.doc, [{ op: 'setMeta', colors: r.colors }]).doc;
      const after = { ...d, doc: next };
      expect([drawn(after, 0), drawn(after, 1)]).toEqual(before);
    });

    it('takes the colours of a list for a chart that has automatic ones', () => {
      const d = measures([['positive', 'negative'], undefined]);
      expect(assignEntityColors(d.doc, d.results).colors).toEqual({ revenue: 'positive', cost: 'negative' });
    });

    it('leaves lists that disagree to the author', () => {
      const d = measures([
        ['positive', 'negative'],
        ['negative', 'positive'],
      ]);
      const r = assignEntityColors(d.doc, d.results);
      expect(r.conflicts).toEqual(['cost', 'revenue']);
      expect(r.colors).toEqual({});
    });
  });

  it('leaves several neutral entities of one chart to the author', () => {
    const sets = [
      ['France', 'Germany', 'Poland'],
      ['France', 'Germany', 'Poland'],
    ];
    const d = lines(sets, undefined, [
      { Poland: 'accent-1', France: 'neutral', Germany: 'neutral' },
      undefined,
    ]);
    const r = assignEntityColors(d.doc, d.results);
    expect(r.conflicts).toEqual(['France', 'Germany']);
    expect(r.colors).toEqual({ Poland: 'accent-1' });
    const next = { ...d, doc: applyOps(d.doc, [{ op: 'setMeta', colors: r.colors }]).doc };
    const second = drawnColors(
      next.doc.widgets[1]!,
      next.results.get('w1')!.table,
      next.doc.colors,
      THEMES.light,
    );
    expect(second.get('France')).not.toBe(second.get('Germany'));
  });
});

describe('cost of the colour check', () => {
  // 60 line charts over 30 datasets of 10,000 rows with 450 distinct series values, most of them shared.
  const heavy = () => {
    const ids = Array.from({ length: 30 }, (_, d) => `d${d}`);
    const doc = DashboardDocSchema.parse({
      schemaVersion: 1,
      title: 't',
      datasets: ids.map((id) => ({ id, name: id, source: { kind: 'inline', rows: [] }, transforms: [] })),
      widgets: ids.flatMap((id) =>
        ['a', 'b'].map((w) => ({
          id: `${w}-${id}`,
          type: 'chart',
          datasetId: id,
          // A different limit for the second chart: its rows are not the first one's.
          config: {
            kind: 'line',
            x: 'day',
            y: ['n'],
            series: 'country',
            maxPoints: w === 'a' ? 5_000 : 9_000,
          },
        })),
      ),
    });
    const results = new Map<string, DatasetResult>();
    ids.forEach((id, d) => {
      const rows = Array.from({ length: 10_000 }, (_, i) => ({
        day: i,
        country: `c${(i * 7 + d * 150) % 450}`,
        n: i,
      }));
      results.set(id, {
        datasetId: id,
        table: inferTable(rows),
        fetchedAt: '2026-12-12T00:00:00Z',
        hash: id,
        truncated: false,
      });
    });
    return { doc, results };
  };

  it('compares names with one collator and gives both answers from one scan', () => {
    // localeCompare with options builds a collator per comparison: 1,000 series values took over a second.
    const spy = vi.spyOn(String.prototype, 'localeCompare');
    try {
      const { doc, results } = heavy();
      const review = reviewEntityColors(doc, results);
      expect(spy).not.toHaveBeenCalled();
      expect(review.mismatches).toEqual(colourMismatches(doc, results));
      expect(review.assignment).toEqual(assignEntityColors(doc, results));
    } finally {
      spy.mockRestore();
    }
  });
});
