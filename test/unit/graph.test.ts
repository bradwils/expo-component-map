import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { buildGraph } from '../../src/analyzer';
import { fixture, loadFixture } from './helpers';

const root = fixture('basic-app');
const p = (rel: string): string => path.join(root, rel);

test('buildGraph produces a JSON-serializable graph with all node and edge kinds', async () => {
  const idx = await loadFixture('basic-app');
  const g = buildGraph(idx);
  const roundTrip = JSON.parse(JSON.stringify(g));
  assert.deepEqual(roundTrip, g);

  const node = (id: string) => g.nodes.find((n) => n.id === id);
  const kinds = new Set(g.nodes.map((n) => n.kind));
  for (const k of ['route', 'layout', 'screen', 'component', 'external']) assert.ok(kinds.has(k as never), `node kind ${k}`);
  const ekinds = new Set(g.edges.map((e) => e.kind));
  for (const k of ['renders', 'routeChild', 'navigatorChild', 'uses']) assert.ok(ekinds.has(k as never), `edge kind ${k}`);

  // Every edge refers to existing nodes; ids are unique.
  const ids = new Set(g.nodes.map((n) => n.id));
  assert.equal(ids.size, g.nodes.length);
  for (const e of g.edges) assert.ok(ids.has(e.from) && ids.has(e.to), `${e.from} -> ${e.to}`);

  // (tabs) layout -> index route via a NativeTabs.Trigger
  const tabsLayout = `route:${p('src/app/(tabs)/_layout.tsx')}`;
  assert.equal(node(tabsLayout)!.kind, 'layout');
  assert.equal(node(tabsLayout)!.meta!.navigator, 'NativeTabs');
  const navEdges = g.edges.filter((e) => e.from === tabsLayout && e.kind === 'navigatorChild');
  assert.equal(navEdges.length, 4);
  assert.ok(navEdges.some((e) => e.to === `route:${p('src/app/(tabs)/index.tsx')}` && e.meta!.tag === 'NativeTabs.Trigger'));

  // route file -> screen component -> renders Card (2x) and an external Link
  const home = `${p('src/app/(tabs)/index.tsx')}#HomeScreen`;
  assert.equal(node(home)!.kind, 'screen');
  assert.ok(g.edges.some((e) => e.kind === 'uses' && e.from === `route:${p('src/app/(tabs)/index.tsx')}` && e.to === home));
  const cardEdge = g.edges.find((e) => e.kind === 'renders' && e.from === home && e.to === `${p('src/components/Card.tsx')}#Card`);
  assert.equal(cardEdge!.meta!.count, 2);
  assert.ok(g.edges.some((e) => e.from === home && e.to === 'ext:expo-router#Link'));
  assert.equal(node('ext:expo-router/native-tabs#NativeTabs.Trigger')!.kind, 'external');
});
