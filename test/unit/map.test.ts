import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { buildGraph } from '../../src/analyzer';
import {
  DEFAULT_OPTIONS,
  defaultExpanded,
  focusGraph,
  GraphIndex,
  MORE_PREFIX,
  searchNodes,
  StructureTree,
  visibleTree,
  type TreeNode,
} from '../../src/map/derive';
import { fixture, loadFixture } from './helpers';

const root = fixture('basic-app');
const p = (rel: string): string => path.join(root, rel);

async function setup(opts = DEFAULT_OPTIONS) {
  const idx = await loadFixture('basic-app');
  const gi = new GraphIndex(buildGraph(idx));
  return { gi, tree: new StructureTree(gi, opts) };
}

const kids = (tree: StructureTree, n: TreeNode) => tree.children(n);
const byLabel = (list: TreeNode[], label: string) => list.find((n) => n.label === label);

test('buildGraph adds navigator and element nodes with config/opens edges', async () => {
  const { gi } = await setup();
  const nav = gi.nodes.get(`nav:${p('src/app/(tabs)/_layout.tsx')}`)!;
  assert.equal(nav.kind, 'navigator');
  assert.equal(nav.label, 'NativeTabs');
  assert.equal(nav.file, p('src/components/app-tabs.tsx'));
  assert.equal(nav.meta!.hostComponent, `${p('src/components/app-tabs.tsx')}#AppTabs`);
  const triggers = gi.out(nav.id, 'config').map((e) => gi.nodes.get(e.to)!);
  assert.deepEqual(
    triggers.filter((t) => t.label === 'NativeTabs.Trigger').map((t) => t.meta!['prop:name']),
    ['"index"', '"explore"', '"profile"', '"search"'],
  );
  const index = triggers[0];
  assert.deepEqual(gi.out(index.id, 'opens').map((e) => e.to), [`route:${p('src/app/(tabs)/index.tsx')}`]);
  const icon = gi.nodes.get(gi.out(index.id, 'config')[0].to)!;
  assert.equal(icon.label, 'NativeTabs.Trigger.Icon');
  assert.equal(icon.meta!.originKey, 'ext:expo-router/native-tabs#NativeTabs.Trigger.Icon');
  assert.equal(icon.meta!['prop:sf'], '"house.fill"');
});

test('App structure: root layout -> Stack -> (tabs) layout -> NativeTabs -> Triggers -> Icon/Label + route', async () => {
  const { tree } = await setup();
  const [rootLayout] = tree.roots();
  assert.equal(rootLayout.kind, 'layout');
  assert.match(rootLayout.sub!, /RootLayout · Stack/);

  const rootKids = kids(tree, rootLayout);
  const stack = rootKids[0];
  assert.equal(stack.kind, 'navigator');
  assert.equal(stack.label, '<Stack>');
  // The layout's own wrapper component is listed, the Stack/Stack.Screen externals are not.
  assert.ok(byLabel(rootKids, 'ThemeProvider'));
  assert.ok(!rootKids.some((n) => n.label === 'Stack.Screen'));

  const screens = kids(tree, stack);
  assert.deepEqual(
    screens.filter((n) => n.edge === 'config').map((n) => n.sub),
    ['name="(tabs)"', 'name="modal"', 'name="+not-found"'],
  );
  // Routes without a Stack.Screen still show up (Expo Router adds them automatically); +html does not.
  const implicit = screens.filter((n) => n.edge === 'implicit').map((n) => n.label);
  assert.ok(implicit.includes('settings.tsx'), implicit.join());
  assert.ok(implicit.includes('[...rest].tsx'), implicit.join());
  assert.ok(!implicit.some((l) => l.startsWith('+html')));

  // Stack.Screen name="(tabs)" opens the (tabs) layout.
  const tabsLayout = kids(tree, screens[0])[0];
  assert.equal(tabsLayout.kind, 'layout');
  assert.equal(tabsLayout.edge, 'opens');
  assert.equal(tabsLayout.label, '(tabs)/_layout.tsx');

  const tabsKids = kids(tree, tabsLayout);
  const nativeTabs = tabsKids[0];
  assert.equal(nativeTabs.label, '<NativeTabs>');
  assert.equal(nativeTabs.sub, 'in app-tabs.tsx');
  // AppTabs only hosts the navigator, so it is not repeated as a separate child.
  assert.equal(tabsKids.length, 1);

  const items = kids(tree, nativeTabs);
  const triggers = items.filter((n) => n.label === '<NativeTabs.Trigger>');
  assert.equal(triggers.length, 4);
  const home = kids(tree, triggers[0]);
  assert.deepEqual(home.map((n) => n.label), ['<NativeTabs.Trigger.Icon>', '<NativeTabs.Trigger.Label>', 'index.tsx']);
  assert.equal(home[1].sub, '“Home”');
  assert.equal(home[2].kind, 'route');
  assert.equal(home[2].edge, 'opens');
  assert.match(home[2].sub!, /^HomeScreen · \//);

  // The route's children are what its screen component renders.
  const homeRenders = kids(tree, home[2]).map((n) => n.label);
  assert.ok(homeRenders.includes('Card'), homeRenders.join());

  // A local component inside the navigator config expands into its own render tree.
  const accessory = byLabel(items, '<NativeTabs.BottomAccessory>')!;
  const mini = kids(tree, accessory)[0];
  assert.equal(mini.label, '<MiniPlayer>');

  // Nested layout: Trigger "profile" opens profile/_layout with its own Stack.
  const profile = kids(tree, triggers[2]).find((n) => n.kind === 'layout')!;
  assert.equal(profile.label, 'profile/_layout.tsx');
  assert.equal(kids(tree, profile)[0].label, '<Stack>');
});

test('primitive and package toggles filter rendered components', async () => {
  const { gi } = await setup();
  const homeRoute = (tree: StructureTree) => tree.find((n) => n.label === 'index.tsx' && n.kind === 'route')[0];
  const labels = (opts: typeof DEFAULT_OPTIONS) => {
    const tree = new StructureTree(gi, opts);
    return tree.children(homeRoute(tree)).map((n) => n.label);
  };
  const all = labels({ showExternal: true, hidePrimitives: false, hideRootStubs: false });
  const noPrims = labels({ showExternal: true, hidePrimitives: true, hideRootStubs: false });
  const local = labels({ showExternal: false, hidePrimitives: true, hideRootStubs: false });
  assert.ok(all.includes('View') || all.includes('ScrollView') || all.includes('Text'), all.join());
  assert.ok(!noPrims.some((l) => ['View', 'ScrollView', 'Text'].includes(l)), noPrims.join());
  assert.ok(noPrims.includes('Link'), noPrims.join());
  assert.ok(!local.includes('Link'));
  assert.ok(local.includes('Card'));
});

test('hideRootStubs drops childless routes directly under app/ and keeps the others', async () => {
  const off = await setup();
  const on = await setup({ ...DEFAULT_OPTIONS, hideRootStubs: true });
  const appDir = off.gi.graph.appDir!;
  const isRootRoute = (gi: GraphIndex, n: TreeNode) => {
    const file = gi.nodes.get(n.ref)?.file;
    return n.kind === 'route' && !!file && path.dirname(file) === appDir;
  };
  const before = off.tree.find(() => true);
  const after = new Set(on.tree.find(() => true).map((n) => n.id));
  const rootRoutes = before.filter((n) => isRootRoute(off.gi, n));
  const stubs = rootRoutes.filter((n) => off.tree.children(n).length === 0);
  const kept = rootRoutes.filter((n) => off.tree.children(n).length > 0);
  assert.ok(stubs.length > 0, 'fixture has childless root-level routes');
  assert.ok(kept.length > 0, 'fixture has root-level routes with content');
  for (const s of stubs) assert.ok(!after.has(s.id), `${s.id} should be hidden`);
  for (const k of kept) assert.ok(after.has(k.id), `${k.id} should stay`);
  assert.ok(after.size < before.length);
});

test('visibleTree honours expansion, per-parent limits and the node cap', async () => {
  const { tree } = await setup();
  const expanded = defaultExpanded(tree);
  const v = visibleTree(tree, expanded);
  assert.ok(v.nodes.some((n) => n.label === '<NativeTabs.Trigger.Icon>'), 'navigator skeleton is open by default');
  assert.ok(v.nodes.length < 120);
  for (const e of v.edges) assert.ok(v.nodes.some((n) => n.id === e.from) && v.nodes.some((n) => n.id === e.to));
  const nav = v.nodes.find((n) => n.label === '<NativeTabs>')!;
  assert.ok(nav.expanded && nav.childCount >= 5);

  const limited = visibleTree(tree, expanded, { perParent: 2 });
  const more = limited.nodes.find((n) => n.id === `${MORE_PREFIX}${nav.id}`)!;
  assert.equal(more.kind, 'more');
  assert.equal(more.label, `+ ${nav.childCount - 2} more…`);
  assert.equal(limited.nodes.filter((n) => n.parent === nav.id && n.kind !== 'more').length, 2);

  const capped = visibleTree(tree, expanded, { cap: 5 });
  assert.equal(capped.nodes.length, 5);
  assert.ok(capped.truncated);

  // Collapsed root: only the root is drawn.
  assert.equal(visibleTree(tree, new Set()).nodes.length, 1);
  // Ids are stable across rebuilds, so expansion state survives a refresh.
  const again = new StructureTree(tree.gi, DEFAULT_OPTIONS);
  assert.deepEqual(visibleTree(again, expanded).nodes.map((n) => n.id), v.nodes.map((n) => n.id));
});

test('focus on NativeTabs.Trigger.Icon shows its Triggers up to the (tabs) layout', async () => {
  const { gi } = await setup();
  const f = focusGraph(gi, 'ext:expo-router/native-tabs#NativeTabs.Trigger.Icon', DEFAULT_OPTIONS);
  const focus = f.nodes.find((n) => n.role === 'focus')!;
  assert.equal(focus.label, 'NativeTabs.Trigger.Icon');
  const ups = f.nodes.filter((n) => n.role === 'up');
  assert.equal(ups.filter((n) => n.label === '<NativeTabs.Trigger.Icon>').length, 3);
  assert.equal(ups.filter((n) => n.label === '<NativeTabs.Trigger>').length, 3);
  assert.ok(ups.some((n) => n.kind === 'navigator'));
  assert.ok(ups.some((n) => n.id === `route:${p('src/app/(tabs)/_layout.tsx')}`), 'reaches the hosting layout');
  // The file-level "AppTabs renders Icon" edge is left out: the Icon instances already show it.
  assert.ok(!ups.some((n) => n.label === 'AppTabs'));
  for (const e of f.edges) assert.ok(f.nodes.some((n) => n.id === e.from) && f.nodes.some((n) => n.id === e.to));
});

test('focus on Card: routes that render it (merged with their screens) and what it renders', async () => {
  const { gi } = await setup();
  const card = `${p('src/components/Card.tsx')}#Card`;
  const f = focusGraph(gi, card, DEFAULT_OPTIONS);
  const ups = f.nodes.filter((n) => n.role === 'up');
  const home = `route:${p('src/app/(tabs)/index.tsx')}`;
  assert.ok(ups.some((n) => n.id === home), ups.map((n) => n.id).join('\n'));
  // HomeScreen is drawn as the route, not as a second node.
  assert.ok(!f.nodes.some((n) => n.id === `${p('src/app/(tabs)/index.tsx')}#HomeScreen`));
  assert.ok(f.edges.some((e) => e.from === home && e.to === card && e.kind === 'renders'));
  assert.ok(f.nodes.every((n) => n.role !== 'down' || n.kind !== 'external' || !['View', 'Text'].includes(n.label)));

  // Focusing a screen component focuses its route.
  const g = focusGraph(gi, `${p('src/app/(tabs)/index.tsx')}#HomeScreen`, DEFAULT_OPTIONS);
  assert.equal(g.nodes.find((n) => n.role === 'focus')!.id, home);
  assert.ok(g.nodes.some((n) => n.role === 'up' && n.label === '<NativeTabs.Trigger>'), 'route focus shows the Trigger that opens it');

  const capped = focusGraph(gi, card, DEFAULT_OPTIONS, { cap: 3 });
  assert.equal(capped.nodes.length, 3);
  assert.ok(capped.omitted > 0);
});

test('searchNodes ranks exact and prefix matches first and includes package components', async () => {
  const { gi } = await setup();
  const hits = searchNodes(gi, 'NativeTabs.Trigger.Icon');
  assert.equal(hits[0].id, 'ext:expo-router/native-tabs#NativeTabs.Trigger.Icon');
  assert.equal(searchNodes(gi, 'card')[0].label, 'Card');
  assert.ok(searchNodes(gi, 'Trigger').every((h) => h.kind !== ('element' as never)));
  assert.ok(searchNodes(gi, 'explore').some((h) => h.kind === 'route'));
});
