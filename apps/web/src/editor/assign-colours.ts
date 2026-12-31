import type { EntityColorAssignment } from '@patchbay/core';

const things = (n: number) => `${n} thing${n === 1 ? '' : 's'}`;

/** What the toast says after "Assign colours": what was done, then what the author still has to decide. */
export function assignMessage(r: EntityColorAssignment): string {
  const parts: string[] = [];
  if (r.added.length > 0) parts.push(`Gave ${things(r.added.length)} a colour.`);
  else if (r.shared === 0) parts.push('No entity appears in more than one widget.');
  else if (r.conflicts.length === 0 && r.left.length === 0) {
    parts.push('Everything shared already has a colour.');
  }
  if (r.left.length > 0) {
    parts.push(
      `${r.left.length} more ${r.left.length === 1 ? 'stays' : 'stay'} automatic: no palette colours are left.`,
    );
  }
  if (r.conflicts.length === 1) {
    parts.push(`Choose a colour for "${r.conflicts[0]}" yourself: the ones set in its widgets clash.`);
  } else if (r.conflicts.length > 1) {
    parts.push(
      `Choose colours for "${r.conflicts[0]}" and ${r.conflicts.length - 1} more yourself: the ones set in their widgets clash.`,
    );
  }
  return parts.join(' ');
}
