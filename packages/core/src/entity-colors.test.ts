import { describe, expect, it } from 'vitest';
import { buildChartOption, type ColorMap, drawnColors, inferTable, THEMES, WidgetSchema } from './index.ts';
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
