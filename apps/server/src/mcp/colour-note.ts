import { type DashboardDoc, type DatasetResult, reviewEntityColors } from '@patchbay/core';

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
  const { mismatches, assignment } = reviewEntityColors(doc, results);
  const { colors, added, conflicts, left } = assignment;
  const fixed = new Set(added);
  const clash = new Set(conflicts);
  const stay = new Set(left);
  const fixable = mismatches.filter((n) => fixed.has(n));
  const open = mismatches.filter((n) => clash.has(n));
  const automatic = mismatches.filter((n) => stay.has(n));
  // Entities that stay automatic cannot be helped, so they alone are no reason to speak.
  if (fixable.length === 0 && open.length === 0) return null;
  const header = `Colours differ between widgets: ${names(mismatches)}.`;
  const lines: string[] = [];
  // The header names every entity once; the fix sentence goes first when there is one.
  if (fixable.length) {
    lines.push(`${header} Fix with apply_operations: ${JSON.stringify({ op: 'setMeta', colors })}`);
  }
  if (open.length) {
    const choose = `Choose ${open.length === 1 ? 'a colour' : 'colours'} for ${names(open)} with setMeta colors (it replaces the whole map, so keep the existing entries).`;
    lines.push(fixable.length ? choose : `${header} ${choose}`);
  }
  if (automatic.length) {
    lines.push(
      `${names(automatic)} ${automatic.length === 1 ? 'stays' : 'stay'} automatic: no palette colours are left.`,
    );
  }
  return lines.join('\n');
}
