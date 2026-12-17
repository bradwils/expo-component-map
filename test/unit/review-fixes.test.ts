/**
 * Regression tests for issues found in code review. Each test builds a small
 * throw-away project on disk.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  analyzeFile,
  buildGraph,
  buildRouteTree,
  componentId,
  listSourceFiles,
  ProjectIndex,
  resolveRouteName,
  type RouteNode,
} from '../../src/analyzer';
import { DEFAULT_OPTIONS, focusGraph, GraphIndex, StructureTree, type TreeNode } from '../../src/map/derive';

const TSCONFIG = JSON.stringify({ compilerOptions: { paths: { '@/*': ['./*'] } } });

/** Write `files` (relative path -> content) into a fresh temp folder and return its path. */
function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'expo-map-'));
  for (const [rel, text] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  }
  return root;
}

async function indexProject(files: Record<string, string>): Promise<{ root: string; idx: ProjectIndex; p: (rel: string) => string }> {
  const root = makeProject({ 'tsconfig.json': TSCONFIG, ...files });
  const idx = new ProjectIndex(root);
  await idx.indexAll();
  return { root, idx, p: (rel) => path.join(root, rel) };
}

const tagOf = (idx: ProjectIndex, file: string, tag: string) => idx.getFile(file)!.jsx.find((u) => u.tag === tag)!;

// 1 -------------------------------------------------------------------------

test('folder rename/delete drops stale entries and a new folder is indexed (refreshFile on folders)', async () => {
  const { idx, p } = await indexProject({
    'app/index.tsx': `import { Btn } from '@/components/ui/Btn';\nexport default function Home() { return <Btn />; }`,
    'components/ui/Btn.tsx': `export function Btn() { return <Text />; }`,
    'components/ui/nested/Deep.tsx': `export function Deep() { return <Text />; }`,
  });
  assert.ok(idx.getFile(p('components/ui/Btn.tsx')));

  fs.renameSync(p('components/ui'), p('components/kit'));
  await idx.refreshFile(p('components/ui')); // delete event for the old folder
  await idx.refreshFile(p('components/kit')); // create event for the new folder
  assert.equal(idx.getFile(p('components/ui/Btn.tsx')), undefined, 'old path dropped');
  assert.equal(idx.getFile(p('components/ui/nested/Deep.tsx')), undefined);
  assert.ok(idx.getFile(p('components/kit/Btn.tsx')), 'new folder indexed');
  assert.ok(idx.getFile(p('components/kit/nested/Deep.tsx')), 'nested files of the new folder indexed');

  fs.rmSync(p('components/kit'), { recursive: true });
  await idx.refreshFile(p('components/kit'));
  assert.equal(idx.allComponents().some((c) => c.name === 'Btn' || c.name === 'Deep'), false);
});

// 2 -------------------------------------------------------------------------

test('mutual named re-export (import + export { X } in both files) does not overflow the stack', async () => {
  const { idx, p } = await indexProject({
    'lib/a.ts': `import { X } from './b';\nexport { X };`,
    'lib/b.ts': `import { X } from './a';\nexport { X };`,
    'app/index.tsx': `import { X } from '@/lib/a';\nexport default function Home() { return <X />; }`,
  });
  assert.doesNotThrow(() => idx.externalComponents());
  assert.equal(idx.resolveUsage(p('app/index.tsx'), tagOf(idx, p('app/index.tsx'), 'X')).kind, 'unknown');
});

// 3 -------------------------------------------------------------------------

test('same-named nested components in one file get distinct keys, usages and render trees', async () => {
  const { idx, p } = await indexProject({
    'components/Dupes.tsx': `import { View, Text } from 'react-native';
export function ListA() { function Item() { return <View />; } return <Item />; }
export function ListB() { function Item() { return <Text />; } return <><Item /><Item /></>; }`,
  });
  const file = p('components/Dupes.tsx');
  const items = idx.allComponents().filter((c) => c.name === 'Item');
  assert.equal(items.length, 2);
  assert.equal(items[0].name, 'Item', 'display name unchanged');
  const keys = idx.localComponentEntries().filter((e) => e.def!.name === 'Item').map((e) => e.key);
  assert.equal(new Set(keys).size, 2, `distinct keys: ${keys.join(', ')}`);
  const [inA, inB] = [...items].sort((a, b) => a.pos.line - b.pos.line);
  assert.equal(inA.scope, 'ListA');
  assert.equal(idx.usagesOfComponent(inA).length, 1);
  assert.equal(idx.usagesOfComponent(inB).length, 2);
  assert.deepEqual(idx.renderTree(inA).map((n) => n.usage.tag), ['View']);
  assert.deepEqual(idx.renderTree(inB).map((n) => n.usage.tag), ['Text']);
  assert.equal(idx.findComponentByKey(`${file}#${componentId(inB)}`), inB);
});

// 4 -------------------------------------------------------------------------

test('navigator detection: re-exported layout component and Tabs ranked above an early <Slot/>', async () => {
  const { idx, p } = await indexProject({
    'app/_layout.tsx': `export { default } from '@/layouts/RootLayout';`,
    'layouts/RootLayout.tsx': `import { Stack } from 'expo-router';
export default function RootLayout() { return <Stack><Stack.Screen name="(tabs)" /></Stack>; }`,
    'app/(tabs)/_layout.tsx': `import { Slot, Tabs } from 'expo-router';
import { useState } from 'react';
import { Ionicons } from '@expo/vector-icons';
export default function TabLayout() {
  const [ready] = useState(false);
  if (!ready) return <Slot />;
  return (
    <Tabs screenOptions={{ tabBarIcon: () => <Ionicons name="x" /> }}>
      <Tabs.Screen name="index" options={{ tabBarIcon: ({ color }) => <Ionicons name="home" color={color} /> }} />
    </Tabs>
  );
}`,
    'app/(tabs)/index.tsx': `export default function Home() { return null; }`,
    // The Expo template pattern: the navigator lives in a helper component of the same file.
    'app/(tabs)/other/_layout.tsx': `import { Stack } from 'expo-router';
function Nav() { return <Stack />; }
export default function OtherLayout() { return <Provider><Nav /></Provider>; }`,
  });
  const root = idx.layoutInfo(p('app/_layout.tsx'));
  assert.equal(root.navigator, 'Stack');
  assert.equal(root.navigatorFile, p('layouts/RootLayout.tsx'));
  assert.equal(root.config[0].target, p('app/(tabs)/_layout.tsx'));

  const tabs = idx.layoutInfo(p('app/(tabs)/_layout.tsx'));
  assert.equal(tabs.navigator, 'Tabs');
  // screenOptions JSX is labelled with its prop path and is not mistaken for a screen.
  const icon = tabs.config.find((c) => c.usage.viaProp === 'screenOptions.tabBarIcon')!;
  assert.ok(icon, 'screenOptions.tabBarIcon child');
  assert.equal(icon.target, undefined);
  const screen = tabs.config.find((c) => c.usage.tag === 'Tabs.Screen')!;
  assert.equal(screen.target, p('app/(tabs)/index.tsx'));
  assert.deepEqual(screen.children.map((c) => c.usage.viaProp), ['options.tabBarIcon']);

  assert.equal(idx.layoutInfo(p('app/(tabs)/other/_layout.tsx')).navigator, 'Stack');
});

// 5 -------------------------------------------------------------------------

test('a re-export cycle does not poison the export cache for other entry points', async () => {
  const { idx, p } = await indexProject({
    'circ/a.ts': `export * from './b';\nexport * from './c';`,
    'circ/b.ts': `export * from './a';`,
    'circ/c.tsx': `export function Loop() { return <View />; }`,
    'app/one.tsx': `import { Loop } from '@/circ/a';\nexport default function One() { return <Loop />; }`,
    'app/two.tsx': `import { Loop } from '@/circ/b';\nexport default function Two() { return <Loop />; }`,
  });
  assert.equal(idx.resolveName(p('app/one.tsx'), 'Loop').kind, 'local');
  assert.equal(idx.resolveName(p('app/two.tsx'), 'Loop').kind, 'local', 'b -> a -> c still resolves after a was queried first');
});

// 6 -------------------------------------------------------------------------

test('export * as NS from ./x, then <NS.Thing> (and <UI.NS.Thing>) resolves', async () => {
  const { idx, p } = await indexProject({
    'components/thing.tsx': `export function Thing() { return <View />; }`,
    'components/barrel/index.ts': `export * as NS from '../thing';`,
    'app/index.tsx': `import { NS } from '@/components/barrel';
import * as UI from '@/components/barrel';
export default function Home() { return <><NS.Thing /><UI.NS.Thing /></>; }`,
  });
  const thing = idx.findComponent(p('components/thing.tsx'), 'Thing')!;
  assert.equal(idx.usagesOfComponent(thing).length, 2);
});

// 7 -------------------------------------------------------------------------

test('higher-order component wrappers: withAuth(Screen), observer(() => <View/>), styled(View), connect()(X)', () => {
  const fa = analyzeFile(
    '/p/app/screen.tsx',
    `import { observer } from 'mobx-react-lite';
     import styled from 'styled-components/native';
     function Screen() { return <View />; }
     export const Observed = observer(() => <View />);
     export const Box = styled(View)\`flex: 1;\`;
     export const Plain = styled(View);
     export const Connected = connect(mapState)(Screen);
     export const Ctx = createContext(Default);
     export const Memoed = useMemo(() => <View />, []);
     export default withAuth(observer(Screen));`,
  );
  const byName = Object.fromEntries(fa.components.map((c) => [c.name, c]));
  assert.equal(byName.Observed?.wrapper, 'observer');
  assert.equal(byName.Box?.wrapper, 'styled');
  assert.equal(byName.Plain?.wrapper, 'styled');
  assert.equal(byName.Connected?.wrapper, 'connect');
  assert.equal(byName.Ctx, undefined, 'createContext is not a component wrapper');
  assert.equal(byName.Memoed, undefined, 'hooks are not component wrappers');
  assert.equal(fa.exports.find((e) => e.exported === 'default')?.local, 'Screen');
});

test('export default withAuth(Screen) makes Screen the route screen component', async () => {
  const { idx, p } = await indexProject({
    'app/index.tsx': `import { withAuth } from '@/lib/auth';
function HomeScreen() { return <View />; }
export default withAuth(HomeScreen);`,
  });
  assert.equal(idx.defaultExportComponent(p('app/index.tsx'))?.name, 'HomeScreen');
});

// 8 -------------------------------------------------------------------------

test('a navigator name pointing at a folder without _layout/index resolves to a route file, never the folder', () => {
  const app = '/p/app';
  const tree = buildRouteTree(app, [`${app}/(auth)/_layout.tsx`, `${app}/(auth)/(inner)/deep.tsx`, `${app}/(auth)/(empty)/(more)/x.tsx`]);
  const auth = tree.children.find((c) => c.segment === '(auth)') as RouteNode;
  assert.equal(resolveRouteName(auth, '(inner)'), `${app}/(auth)/(inner)/deep.tsx`);
  assert.equal(resolveRouteName(auth, '(empty)'), `${app}/(auth)/(empty)/(more)/x.tsx`);
});

// 9 -------------------------------------------------------------------------

test('case-mismatched import (./row vs Row.tsx) resolves on a case-insensitive disk', async (t) => {
  const { idx, p } = await indexProject({
    'components/Row.tsx': `export default function Row() { return <View />; }`,
    'app/index.tsx': `import Row from '../components/row';\nexport default function Home() { return <Row />; }`,
  });
  if (!fs.existsSync(p('components/row.tsx'))) {
    t.skip('file system is case-sensitive (the import really is broken there)');
    return;
  }
  const row = idx.findComponent(p('components/Row.tsx'), 'Row')!;
  assert.equal(idx.usagesOfComponent(row).length, 1);
});

// Smaller items ---------------------------------------------------------------

test('components passed as props (component={X}, ItemSeparatorComponent={Sep}) count as "reference" usages', async () => {
  const { idx, p } = await indexProject({
    'screens/Home.tsx': `import { FlatList, View } from 'react-native';
import { Stack } from 'expo-router';
const Sep = () => <View />;
const Header = () => <View />;
const Items = [1, 2];
export default function Home() {
  return (
    <>
      <Stack.Screen name="x" component={Header} />
      <FlatList data={Items} ItemSeparatorComponent={Sep} ListHeaderComponent={Header} renderItem={null as any} />
    </>
  );
}`,
  });
  const file = p('screens/Home.tsx');
  const sep = idx.findComponent(file, 'Sep')!;
  const header = idx.findComponent(file, 'Header')!;
  const sepUses = idx.usagesOfComponent(sep);
  assert.equal(sepUses.length, 1);
  assert.equal(sepUses[0].kind, 'reference');
  assert.equal(sepUses[0].prop, 'ItemSeparatorComponent');
  assert.equal(sepUses[0].usage.enclosing, 'Home');
  assert.equal(idx.getFile(file)!.jsx[sepUses[0].usage.parent].tag, 'FlatList');
  assert.deepEqual(idx.usagesOfComponent(header).map((u) => u.prop).sort(), ['ListHeaderComponent', 'component']);
  // `data={Items}` is not a component: not counted anywhere.
  assert.ok(!idx.externalComponents().some((e) => e.origin.name === 'Items'));
});

test('JSX inside navigator option props is labelled with its prop path', () => {
  const fa = analyzeFile(
    '/p/app/_layout.tsx',
    `export default function L() {
       return <Stack.Screen name="login" options={{ headerRight: () => <Btn><Icon /></Btn>, title: 'x' }} />;
     }`,
  );
  const tags = Object.fromEntries(fa.jsx.map((u) => [u.tag, u]));
  assert.equal(tags.Btn.viaProp, 'options.headerRight');
  assert.equal(tags.Btn.parent, tags['Stack.Screen'].index);
  assert.equal(tags.Icon.viaProp, undefined, 'children of the prop JSX are ordinary children');
  assert.equal(tags['Stack.Screen'].viaProp, undefined);
});

test('React.Fragment / Fragment from react are treated like <> (not listed as package components)', async () => {
  const { idx, p } = await indexProject({
    'app/index.tsx': `import React, { Fragment } from 'react';
import * as R from 'react';
export default function Home() {
  return <View><React.Fragment><Text /></React.Fragment><Fragment key="a"><Text /></Fragment><R.Fragment /></View>;
}`,
  });
  const fa = idx.getFile(p('app/index.tsx'))!;
  assert.deepEqual(fa.jsx.map((u) => u.tag), ['View', 'Text', 'Text']);
  assert.ok(fa.jsx.slice(1).every((u) => u.parent === 0), 'fragment children attach to the outer element');
  assert.ok(!idx.externalComponents().some((e) => e.origin.name.includes('Fragment')));
});

test('symlinked folders are followed, with cycles cut', async () => {
  const outside = makeProject({ 'Shared.tsx': `export function Shared() { return <View />; }` });
  const root = makeProject({ 'app/index.tsx': `export default function Home() { return null; }` });
  fs.symlinkSync(outside, path.join(root, 'shared'), 'dir');
  fs.symlinkSync(root, path.join(root, 'loop'), 'dir'); // cycle back to the root
  fs.symlinkSync(path.join(root, 'shared'), path.join(outside, 'back'), 'dir'); // cycle inside the linked folder
  const files = (await listSourceFiles(root)).map((f) => path.relative(root, f));
  assert.deepEqual(files, ['app/index.tsx', 'shared/Shared.tsx']);
});

test('graph: components passed as props become renders edges with meta.reference, and the Map labels them', async () => {
  const { idx, p } = await indexProject({
    'app/_layout.tsx': `import { Stack } from 'expo-router';\nexport default function Root() { return <Stack />; }`,
    'app/index.tsx': `import { FlatList, View } from 'react-native';
const Sep = () => <View />;
function Row() { return <View />; }
export default function Home() {
  return <FlatList data={[]} renderItem={() => <Row />} ItemSeparatorComponent={Sep} ListFooterComponent={Row} />;
}`,
  });
  const g = buildGraph(idx);
  const home = `${p('app/index.tsx')}#Home`;
  const edge = (to: string) => g.edges.find((e) => e.kind === 'renders' && e.from === home && e.to === `${p('app/index.tsx')}#${to}`);
  assert.deepEqual(edge('Sep')!.meta, { count: 1, reference: true, prop: 'ItemSeparatorComponent' });
  assert.equal(edge('Row')!.meta!.reference, undefined, 'also rendered as <Row/>: an ordinary renders edge');
  assert.equal(edge('Row')!.meta!.count, 2);

  const gi = new GraphIndex(g);
  assert.equal(gi.usedInCount(`${p('app/index.tsx')}#Sep`), 1);
  const tree = new StructureTree(gi, DEFAULT_OPTIONS);
  const find = (nodes: TreeNode[], depth: number): TreeNode | undefined => {
    for (const n of nodes) {
      if (n.ref === `${p('app/index.tsx')}#Sep`) return n;
      const hit = depth > 0 ? find(tree.children(n), depth - 1) : undefined;
      if (hit) return hit;
    }
    return undefined;
  };
  const sep = find(tree.roots(), 6);
  assert.ok(sep, 'Sep appears in the App structure tree');
  assert.match(sep.sub ?? '', /as ItemSeparatorComponent/);
  // Focus on Sep: the route whose screen passes it (Home is drawn as its route node) is upstream.
  assert.ok(focusGraph(gi, `${p('app/index.tsx')}#Sep`, DEFAULT_OPTIONS).nodes.some((n) => n.id === `route:${p('app/index.tsx')}`));
});

test('graph and Map handle position-based keys of same-named nested components', async () => {
  const { idx, p } = await indexProject({
    'components/Dupes.tsx': `import { View, Text } from 'react-native';
export function ListA() { function Item() { return <View />; } return <Item />; }
export function ListB() { function Item() { return <Text />; } return <Item />; }`,
  });
  const g = buildGraph(idx);
  const items = g.nodes.filter((n) => n.label === 'Item');
  assert.equal(items.length, 2);
  assert.ok(items.every((n) => n.id.startsWith(`${p('components/Dupes.tsx')}#Item@`)));
  const gi = new GraphIndex(g);
  for (const item of items) {
    assert.equal(gi.usedInCount(item.id), 1);
    assert.equal(gi.rendersCount(item.id), 1);
  }
});
