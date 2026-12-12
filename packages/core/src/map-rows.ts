/**
 * Which rows and entities a map draws. Apart from map.ts on purpose: `entity-colors.ts` (part of the index) needs
 * them, and importing map.ts from the index would put the map option builder into every bundle instead of the
 * browser's lazily loaded map chunk. map.ts re-exports both, so `@patchbay/core/map` keeps offering them.
 */
import { distinctKeys, foldKeys, type Shared } from './chart.ts';
import { type ColorMap, mappedColor } from './colors.ts';
import type { MapConfig } from './schema.ts';
import type { DataTable, Row, Scalar } from './table.ts';

const isLat = (v: Scalar | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 90;
const isLon = (v: Scalar | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 180;

/**
 * The rows a map draws, in table order: the newest `maxPoints` (as charts keep them), minus rows whose coordinates
 * are missing or out of range. `skipped` counts those, so a wrong column choice shows up in the description.
 */
export function mapRows(config: MapConfig, table: DataTable): { rows: Row[]; skipped: number } {
  const recent = table.rows.length > config.maxPoints ? table.rows.slice(-config.maxPoints) : table.rows;
  const rows = recent.filter((r) => isLat(r[config.lat]) && isLon(r[config.lon]));
  return { rows, skipped: recent.length - rows.length };
}

/**
 * The entities a map draws (`rows` are the ones `mapRows` keeps), split and folded as charts split series. Without
 * `series` there is one unnamed group.
 */
export function mapEntities(
  config: MapConfig,
  rows: readonly Row[],
  entityColors: ColorMap | undefined,
  shared?: Shared,
): { keys: string[]; folded: boolean } {
  if (!config.series) return { keys: [''], folded: false };
  const series = config.series;
  const distinct = () => distinctKeys(rows.map((r) => r[series] ?? null));
  return foldKeys(
    shared
      ? shared(`map\0${config.lat}\0${config.lon}\0${series}\0${config.maxPoints}`, distinct)
      : distinct(),
    (k) => mappedColor(k, config.colors, entityColors) !== undefined,
  );
}
