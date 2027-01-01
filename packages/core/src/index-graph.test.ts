/**
 * The map option builder has its own entry, `@patchbay/core/map`, so that only a page with a map loads it. An import
 * that reaches it from the index still builds, and `check-chunks.mjs` passes because the base map stays in its lazy
 * chunk; every page would just grow. Helpers the index needs belong in `map-rows.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = dirname(fileURLToPath(import.meta.url));

/** Relative modules a file loads at run time; whole `import type` and `export type` statements are erased. */
function loads(file: string): string[] {
  const statements = readFileSync(file, 'utf8').matchAll(
    /^(?:import|export)\s+(?!type\b)(?:[^'";]*?\bfrom\s+)?'(\.[^']+)'/gm,
  );
  return [...statements].map((m) => resolve(dirname(file), m[1]!));
}

/** Every module reached from `entry`, with the one that first imports it. */
function graph(entry: string): Map<string, string | null> {
  const seen = new Map<string, string | null>([[resolve(src, entry), null]]);
  for (const file of seen.keys())
    if (file.endsWith('.ts')) for (const next of loads(file)) if (!seen.has(next)) seen.set(next, file);
  return seen;
}

describe('what the index loads', () => {
  it('never reaches the map option builder', () => {
    const reached = graph('index.ts');
    // The walk works: these are reached, directly and through another module.
    expect(reached.has(resolve(src, 'schema.ts'))).toBe(true);
    expect(reached.has(resolve(src, 'map-rows.ts'))).toBe(true);
    const importer = reached.get(resolve(src, 'map.ts'));
    expect(importer && relative(src, importer), 'imports map.ts').toBeUndefined();
  });
});
