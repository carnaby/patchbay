import type { EntityColorAssignment } from '@patchbay/core';
import { describe, expect, it } from 'vitest';
import { assignMessage } from './assign-colours.ts';

const result = (over: Partial<EntityColorAssignment>): EntityColorAssignment => ({
  colors: {},
  shared: 0,
  added: [],
  conflicts: [],
  left: [],
  ...over,
});

describe('assignMessage', () => {
  it('counts what was given a colour', () => {
    expect(assignMessage(result({ shared: 1, added: ['Poland'] }))).toBe('Gave 1 thing a colour.');
    expect(assignMessage(result({ shared: 5, added: ['a', 'b', 'c', 'd', 'e'] }))).toBe(
      'Gave 5 things a colour.',
    );
  });

  it('says when nothing is shared', () => {
    expect(assignMessage(result({}))).toBe('No entity appears in more than one widget.');
  });

  it('says when everything shared already has a colour', () => {
    expect(assignMessage(result({ shared: 3 }))).toBe('Everything shared already has a colour.');
  });

  it('appends the entities that stay automatic', () => {
    expect(assignMessage(result({ shared: 4, added: ['a'], left: ['x'] }))).toBe(
      'Gave 1 thing a colour. 1 more stays automatic: no palette colours are left.',
    );
    expect(assignMessage(result({ shared: 5, added: ['a'], left: ['x', 'y', 'z'] }))).toBe(
      'Gave 1 thing a colour. 3 more stay automatic: no palette colours are left.',
    );
  });

  it('appends conflicts, naming the first', () => {
    expect(assignMessage(result({ shared: 2, added: ['a'], conflicts: ['Poland'] }))).toBe(
      'Gave 1 thing a colour. Choose a colour for "Poland" yourself: the ones set in its widgets clash.',
    );
    expect(assignMessage(result({ shared: 4, added: ['a'], conflicts: ['Poland', 'Spain', 'Italy'] }))).toBe(
      'Gave 1 thing a colour. Choose colours for "Poland" and 2 more yourself: the ones set in their widgets clash.',
    );
  });

  it('starts with the first sentence that applies when nothing was added', () => {
    expect(assignMessage(result({ shared: 2, conflicts: ['Poland'], left: ['x'] }))).toBe(
      '1 more stays automatic: no palette colours are left. Choose a colour for "Poland" yourself: the ones set in its widgets clash.',
    );
    expect(assignMessage(result({ shared: 2, left: ['x', 'y'] }))).toBe(
      '2 more stay automatic: no palette colours are left.',
    );
  });
});
