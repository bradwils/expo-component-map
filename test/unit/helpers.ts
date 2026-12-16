import * as path from 'path';
import { ProjectIndex } from '../../src/analyzer';

/** Absolute path of a fixture project (works from both `test/` and compiled `out/test/`). */
export const FIXTURES = path.resolve(__dirname, '..', '..', ...(__dirname.includes(`${path.sep}out${path.sep}`) ? ['..'] : []), 'test', 'fixtures');

export function fixture(name: string, ...rest: string[]): string {
  return path.join(FIXTURES, name, ...rest);
}

const cache = new Map<string, Promise<ProjectIndex>>();

/** Index a fixture once and share the result between tests (tests must not mutate it). */
export function loadFixture(name: string): Promise<ProjectIndex> {
  let p = cache.get(name);
  if (!p) {
    p = (async () => {
      const idx = new ProjectIndex(fixture(name));
      await idx.indexAll();
      return idx;
    })();
    cache.set(name, p);
  }
  return p;
}
