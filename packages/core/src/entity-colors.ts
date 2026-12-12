/**
 * Which entities a widget draws and in which colour, asked of the same functions the option builders use, so the
 * answer cannot drift from what is on screen.
 */
import { byName, chartEntities, OTHER, type Shared } from './chart.ts';
import { type ColorMap, paletteSlot, seriesColors } from './colors.ts';
import { mapEntities, mapRows } from './map-rows.ts';
import { type DashboardDoc, MAX_COLOR_ENTRIES, type Widget } from './schema.ts';
import type { DataTable } from './table.ts';
import { type ChartTheme, MAX_SERIES, resolveColor, THEMES } from './theme.ts';
import type { DatasetResult } from './types.ts';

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
  shared?: Shared,
): Map<string, string> {
  return new Map(drawnEntities(widget, table, entityColors, theme, shared).map((e) => [e.key, e.color]));
}

interface DrawnEntity {
  key: string;
  /** The colour it is drawn in. */
  color: string;
  /** The colour the widget's colour list gives it by position, as written; the dashboard map wins over a list. */
  listed?: string;
}

/** `drawnColors` with what a colour list names, which the position in the widget's key order decides. */
function drawnEntities(
  widget: Widget,
  table: DataTable,
  entityColors: ColorMap | undefined,
  theme: ChartTheme,
  shared?: Shared,
): DrawnEntity[] {
  const out: DrawnEntity[] = [];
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
    entities = chartEntities(c, table, entityColors, shared);
    colors = c.colors;
  } else if (widget.type === 'map') {
    const c = widget.config;
    if (!c.series) return out;
    if (!has([c.lat, c.lon, c.series, c.size, c.color, c.label])) return out;
    entities = mapEntities(c, mapRows(c, table).rows, entityColors, shared);
    colors = c.colors;
  } else {
    return out;
  }

  const { keys, folded } = entities;
  const palette = seriesColors(keys, colors, theme, {
    entityColors,
    other: folded ? OTHER : undefined,
  });
  const list = Array.isArray(colors) && colors.length > 0 ? colors : undefined;
  keys.forEach((key, i) => {
    // Neither is an entity someone could name: "Other" stands for several (or is muted even when a value has the
    // name), "(empty)" is what a missing value is called.
    if (key === OTHER || key === '(empty)') return;
    const listed = list && i < MAX_SERIES && !inMap(entityColors, key) ? list[i % list.length] : undefined;
    out.push({ key, color: palette[i]!, ...(listed ? { listed } : {}) });
  });
  return out;
}

export interface EntityColorAssignment {
  /** The full merged map for setMeta, existing entries included. */
  colors: ColorMap;
  /** Entities two or more widgets draw, coloured before or not. */
  shared: number;
  added: string[];
  /** Widgets' own colours clash: they disagree, or the colour belongs to another entity. The author has to choose. */
  conflicts: string[];
  /** Shared, but no palette slot or map entry was left. */
  left: string[];
}

interface EntityUse {
  /** How many widgets draw the entity. */
  widgets: number;
  /** What each widget draws it in (light theme). */
  drawn: Set<string>;
  /** Colours widgets' own maps and colour lists name for it. */
  named: string[];
}

/** The colour map holds only non-empty names of at most 200 characters, and `__proto__` would be dropped. */
const fitsMap = (name: string) => name.length >= 1 && name.length <= 200 && name !== '__proto__';

/** The same colour on screen in either theme, however it is written. */
const sameColor = (a: string, b: string) =>
  [THEMES.light, THEMES.dark].some(
    (t) => resolveColor(a, t, 'mark').toLowerCase() === resolveColor(b, t, 'mark').toLowerCase(),
  );

/** Every entity the widgets with data draw. A widget without a result, or with nothing to draw, counts for nothing. */
function entityUse(doc: DashboardDoc, results: ReadonlyMap<string, DatasetResult>): Map<string, EntityUse> {
  const uses = new Map<string, EntityUse>();
  // Widgets on one dataset, column and point limit would each scan the same rows for the same distinct values.
  const memo = new Map<string, string[]>();
  for (const widget of doc.widgets) {
    if (!('datasetId' in widget)) continue;
    const result = results.get(widget.datasetId);
    if (!result) continue;
    const shared: Shared = (key, compute) => {
      const id = `${widget.datasetId}\0${key}`;
      const known = memo.get(id);
      if (known) return known;
      const fresh = compute();
      memo.set(id, fresh);
      return fresh;
    };
    const own = widget.type === 'chart' || widget.type === 'map' ? widget.config.colors : undefined;
    const map = own && !Array.isArray(own) ? own : undefined;
    for (const { key: entity, color, listed } of drawnEntities(
      widget,
      result.table,
      doc.colors,
      THEMES.light,
      shared,
    )) {
      if (!fitsMap(entity)) continue;
      const use = uses.get(entity) ?? { widgets: 0, drawn: new Set<string>(), named: [] };
      uses.set(entity, use);
      use.widgets++;
      use.drawn.add(color.toLowerCase());
      if (listed) use.named.push(listed);
      else if (map && Object.hasOwn(map, entity)) use.named.push(map[entity]!);
    }
  }
  return uses;
}

const inMap = (colors: ColorMap | undefined, entity: string) => !!colors && Object.hasOwn(colors, entity);

/**
 * One colour for every entity that several widgets draw, added to what `doc.colors` already holds. Nothing existing
 * changes; what a widget's own map names is taken over when its widgets agree and left to the author when not.
 */
export function assignEntityColors(
  doc: DashboardDoc,
  results: ReadonlyMap<string, DatasetResult>,
): EntityColorAssignment {
  return assign(doc, entityUse(doc, results));
}

function assign(doc: DashboardDoc, uses: Map<string, EntityUse>): EntityColorAssignment {
  const colors: ColorMap = { ...doc.colors };
  const shared = [...uses.values()].filter((u) => u.widgets >= 2).length;
  const candidates = [...uses]
    .filter(([name, u]) => u.widgets >= 2 && !inMap(doc.colors, name))
    .sort(([a], [b]) => byName(a, b));

  // Colours already named for an entity, by the dashboard or by a widget that draws it, whatever happens to it below.
  const namings: [string, string][] = [
    ...Object.entries(doc.colors ?? {}),
    ...[...uses].flatMap(([name, u]) => u.named.map((c): [string, string] => [name, c])),
  ];
  const conflicts: string[] = [];
  const fromWidgets: [string, string][] = [];
  const automatic: [string, EntityUse][] = [];
  for (const [name, use] of candidates) {
    if (use.named.length === 0) automatic.push([name, use]);
    else if (
      use.named.every((c) => c.toLowerCase() === use.named[0]!.toLowerCase()) &&
      // Grey is for things that are no entity, so several of them may wear it.
      (use.named[0] === 'neutral' ||
        !namings.some(([other, c]) => other !== name && sameColor(c, use.named[0]!)))
    ) {
      fromWidgets.push([name, use.named[0]!]);
    } else conflicts.push(name);
  }

  let room = MAX_COLOR_ENTRIES - Object.keys(colors).length;
  const added: string[] = [];
  const left: string[] = [];
  const taken = new Set<number>();
  const take = (color: string) => {
    for (const theme of [THEMES.light, THEMES.dark]) taken.add(paletteSlot(color, theme));
  };
  for (const [, color] of namings) take(color);

  for (const [name, color] of fromWidgets) {
    if (room <= 0) {
      left.push(name);
      continue;
    }
    colors[name] = color;
    added.push(name);
    room--;
  }

  const free = THEMES.light.categorical.map((_, i) => i).filter((i) => !taken.has(i));
  // Entities in more widgets win a scarce slot; the slots then go out in name order, so a chart that draws exactly
  // these entities looks as it did before.
  const ranked = [...automatic].sort(([a, x], [b, y]) => y.widgets - x.widgets || byName(a, b));
  const capacity = Math.max(0, Math.min(free.length, room));
  const winners = new Set(ranked.slice(0, capacity).map(([name]) => name));
  let next = 0;
  for (const [name] of automatic) {
    if (!winners.has(name)) {
      left.push(name);
      continue;
    }
    colors[name] = `accent-${free[next++]! + 1}` as ColorMap[string];
    added.push(name);
  }

  return {
    colors,
    shared,
    added: added.sort(byName),
    conflicts,
    left: left.sort(byName),
  };
}

/**
 * Entities that two or more widgets draw in different colours (light theme), in name order. One that `doc.colors`
 * names is never reported: a difference then comes from a widget's own colour, which someone chose.
 */
export function colourMismatches(doc: DashboardDoc, results: ReadonlyMap<string, DatasetResult>): string[] {
  return mismatching(doc, entityUse(doc, results));
}

function mismatching(doc: DashboardDoc, uses: Map<string, EntityUse>): string[] {
  return [...uses]
    .filter(([name, u]) => u.widgets >= 2 && u.drawn.size > 1 && !inMap(doc.colors, name))
    .map(([name]) => name)
    .sort(byName);
}

/** Both answers from one scan of the data: for callers that need the mismatches and the map that fixes them. */
export function reviewEntityColors(
  doc: DashboardDoc,
  results: ReadonlyMap<string, DatasetResult>,
): { mismatches: string[]; assignment: EntityColorAssignment } {
  const uses = entityUse(doc, results);
  return { mismatches: mismatching(doc, uses), assignment: assign(doc, uses) };
}
