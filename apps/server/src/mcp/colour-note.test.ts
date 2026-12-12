import {
  applyOps,
  assignEntityColors,
  type ColorMap,
  DashboardDocSchema,
  type DatasetResult,
  inferTable,
} from '@patchbay/core';
import { describe, expect, it } from 'vitest';
import { colourNote } from './colour-note.ts';

/** One line chart per entity set, each on its own dataset; `own[i]` is the chart's own colour map. */
function lines(sets: string[][], colors?: ColorMap, own: (ColorMap | undefined)[] = []) {
  const doc = DashboardDocSchema.parse({
    schemaVersion: 1,
    title: 't',
    datasets: sets.map((_, i) => ({
      id: `w${i}`,
      name: `w${i}`,
      source: { kind: 'inline', rows: [] },
      transforms: [],
    })),
    widgets: sets.map((_, i) => ({
      id: `w${i}`,
      type: 'chart',
      datasetId: `w${i}`,
      config: { kind: 'line', x: 'day', y: ['n'], series: 'country', ...(own[i] ? { colors: own[i] } : {}) },
    })),
    colors,
  });
  const results = new Map<string, DatasetResult>();
  sets.forEach((set, i) => {
    results.set(`w${i}`, {
      datasetId: `w${i}`,
      table: inferTable(
        ['mon', 'tue'].flatMap((day) => set.map((country, n) => ({ day, country, n: n + 1 }))),
      ),
      fetchedAt: '2026-12-12T00:00:00Z',
      hash: `w${i}`,
      truncated: false,
    });
  });
  return { doc, results };
}

describe('colourNote', () => {
  it('names the entities and gives the operation that fixes them', () => {
    const { doc, results } = lines([
      ['Germany', 'Poland', 'Slovakia'],
      ['Poland', 'Slovakia'],
    ]);
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "Poland", "Slovakia". Fix with apply_operations: {"op":"setMeta","colors":{"Poland":"accent-1","Slovakia":"accent-2"}}',
    );
  });

  it('keeps the existing entries in the operation', () => {
    const { doc, results } = lines(
      [
        ['Germany', 'Poland', 'Slovakia'],
        ['Poland', 'Slovakia'],
      ],
      {
        Germany: 'accent-1',
      },
    );
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "Poland", "Slovakia". Fix with apply_operations: {"op":"setMeta","colors":{"Germany":"accent-1","Poland":"accent-2","Slovakia":"accent-3"}}',
    );
  });

  it('quotes names as JSON', () => {
    const { doc, results } = lines([['a', 'Po"land\nnext'], ['Po"land\nnext']]);
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "Po\\"land\\nnext". Fix with apply_operations: {"op":"setMeta","colors":{"Po\\"land\\nnext":"accent-1"}}',
    );
  });

  it('says only what to choose for a conflict', () => {
    const { doc, results } = lines([['Slovakia'], ['Slovakia']], undefined, [
      { Slovakia: 'accent-6' },
      { Slovakia: 'accent-7' },
    ]);
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "Slovakia". Choose a colour for "Slovakia" with setMeta colors (it replaces the whole map, so keep the existing entries).',
    );
  });

  it('gives the fix sentence, then the choose sentence, on separate lines', () => {
    const { doc, results } = lines(
      [
        ['Germany', 'Poland', 'Slovakia'],
        ['Poland', 'Slovakia'],
      ],
      undefined,
      [{ Slovakia: 'accent-6' }, { Slovakia: 'accent-7' }],
    );
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "Poland", "Slovakia". Fix with apply_operations: {"op":"setMeta","colors":{"Poland":"accent-1"}}\nChoose a colour for "Slovakia" with setMeta colors (it replaces the whole map, so keep the existing entries).',
    );
  });

  it('names at most five entities and counts the rest', () => {
    const { doc, results } = lines([
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
      ['B', 'C', 'D', 'E', 'F', 'G', 'H'],
    ]);
    expect(colourNote(doc, results)).toBe(
      'Colours differ between widgets: "B", "C", "D", "E", "F" and 1 more. Fix with apply_operations: {"op":"setMeta","colors":{"B":"accent-1","C":"accent-2","D":"accent-3","E":"accent-4","F":"accent-5","G":"accent-6"}}',
    );
    const names = ['A', 'B', 'C', 'D', 'E', 'F'];
    const clash = lines([names, names], undefined, [
      Object.fromEntries(names.map((n, i) => [n, `accent-${i + 1}`])),
      Object.fromEntries(names.map((n, i) => [n, `accent-${i + 2}`])),
    ]);
    expect(colourNote(clash.doc, clash.results)).toBe(
      'Colours differ between widgets: "A", "B", "C", "D", "E" and 1 more. Choose colours for "A", "B", "C", "D", "E" and 1 more with setMeta colors (it replaces the whole map, so keep the existing entries).',
    );
  });

  it('is null when nothing differs', () => {
    const agree = lines([['Poland'], ['Poland']]);
    expect(colourNote(agree.doc, agree.results)).toBeNull();
    const mapped = lines([['Germany', 'Poland'], ['Poland']], { Poland: 'accent-3' });
    expect(colourNote(mapped.doc, mapped.results)).toBeNull();
    const single = lines([['Germany', 'Poland']]);
    expect(colourNote(single.doc, single.results)).toBeNull();
  });

  describe('with more entities than palette colours', () => {
    // Ten entities in two or three widgets each; every widget stays below the fold limit.
    const ten = () => [
      ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'],
      ['C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'],
      ['A', 'B', 'I', 'J'],
    ];

    it('says which entities stay automatic, on a line of its own at the end', () => {
      const { doc, results } = lines(ten());
      const note = colourNote(doc, results)!.split('\n');
      expect(note).toHaveLength(2);
      expect(note[0]).toContain('Fix with apply_operations');
      expect(note[1]).toBe('"I", "J" stay automatic: no palette colours are left.');
    });

    it('is null once the fix is applied, because only unfixable entities differ', () => {
      const { doc, results } = lines(ten());
      const next = applyOps(doc, [{ op: 'setMeta', colors: assignEntityColors(doc, results).colors }]).doc;
      expect(colourNote(next, results)).toBeNull();
    });

    it('puts the fix, the choice and the entities left on their own lines', () => {
      const { doc, results } = lines(ten(), undefined, [{ C: 'accent-6' }, { C: 'accent-7' }]);
      const note = colourNote(doc, results)!.split('\n');
      expect(note).toHaveLength(3);
      expect(note[0]).toContain('Fix with apply_operations');
      expect(note[1]).toMatch(/^Choose a colour for "C" with setMeta/);
      expect(note[2]).toMatch(/^("[A-Z]", )*"[A-Z]" stays? automatic: no palette colours are left\.$/);
      expect(note[1]).not.toContain('"I"');
    });
  });
});
