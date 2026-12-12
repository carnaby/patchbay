/**
 * Which entities a widget draws and in which colour, asked of the same functions the option builders use, so the
 * answer cannot drift from what is on screen.
 */
import { chartEntities, OTHER } from './chart.ts';
import { type ColorMap, seriesColors } from './colors.ts';
import { mapEntities, mapRows } from './map-rows.ts';
import type { Widget } from './schema.ts';
import type { DataTable } from './table.ts';
import type { ChartTheme } from './theme.ts';

/**
 * Entity -> colour as the widget draws it in `theme`, without "Other" (it stands for several entities, not one).
 * Empty where a colour means something else: no rows, a configured column missing, a measure on its own (one y and
 * no series), and every widget that is neither a chart nor a map.
 */
export function drawnColors(
  widget: Widget,
  table: DataTable,
  entityColors: ColorMap | undefined,
  theme: ChartTheme,
): Map<string, string> {
  const out = new Map<string, string>();
  if (table.rows.length === 0) return out;
  const has = (fields: (string | undefined)[]) =>
    fields.every((f) => f === undefined || table.columns.some((c) => c.name === f));

  let entities: { keys: string[]; folded: boolean };
  let colors: Parameters<typeof seriesColors>[1];
  if (widget.type === 'chart') {
    const c = widget.config;
    if (!has([c.x, ...c.y, c.series])) return out;
    const proportion = c.kind === 'pie' || c.kind === 'donut';
    // Radar ignores `series`, so only its y columns can be entities.
    const split = c.series !== undefined && c.kind !== 'radar';
    if (!proportion && !split && c.y.length < 2) return out;
    entities = chartEntities(c, table, entityColors);
    colors = c.colors;
  } else if (widget.type === 'map') {
    const c = widget.config;
    if (!c.series) return out;
    if (!has([c.lat, c.lon, c.series, c.size, c.color, c.label])) return out;
    entities = mapEntities(c, mapRows(c, table).rows, entityColors);
    colors = c.colors;
  } else {
    return out;
  }

  const { keys, folded } = entities;
  const palette = seriesColors(keys, colors, theme, {
    entityColors,
    other: folded ? OTHER : undefined,
  });
  keys.forEach((key, i) => {
    // Neither is an entity someone could name: "Other" stands for several (or is muted even when a value has the
    // name), "(empty)" is what a missing value is called.
    if (key === OTHER || key === '(empty)') return;
    out.set(key, palette[i]!);
  });
  return out;
}
