import { assignEntityColors, colourMismatches, type DashboardDoc, type DatasetResult } from '@patchbay/core';

const SHOWN = 5;

/** Names come from upstream data, so they are quoted as JSON: a name cannot pass for text of ours. */
function names(list: string[]): string {
  const shown = list.slice(0, SHOWN).map((n) => JSON.stringify(n));
  const more = list.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

/**
 * What an agent that may edit the dashboard should know after a snapshot: entities that widgets draw in different
 * colours, and the setMeta operation that fixes them. Null when nothing differs.
 */
export function colourNote(doc: DashboardDoc, results: ReadonlyMap<string, DatasetResult>): string | null {
  const mismatches = colourMismatches(doc, results);
  if (mismatches.length === 0) return null;
  const { colors, added } = assignEntityColors(doc, results);
  const fixed = new Set(added);
  const fixable = mismatches.filter((n) => fixed.has(n));
  const open = mismatches.filter((n) => !fixed.has(n));
  const lines: string[] = [];
  if (fixable.length) {
    lines.push(
      `Colours differ between widgets: ${names(fixable)}. Fix with apply_operations: ${JSON.stringify({ op: 'setMeta', colors })}`,
    );
  }
  if (open.length) {
    lines.push(
      `Colours differ between widgets: ${names(open)}. Choose ${open.length === 1 ? 'a colour' : 'colours'} for ${names(open)} with setMeta colors (it replaces the whole map, so keep the existing entries).`,
    );
  }
  return lines.join('\n');
}
