import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { ProjectIndex, componentKey, type RouteNode } from '../../src/analyzer';
import { fixture, loadFixture } from './helpers';

const root = fixture('basic-app');
const p = (rel: string): string => path.join(root, rel);
const rel = (f: string): string => path.relative(root, f);

function findRoute(n: RouteNode, relPath: string): RouteNode | undefined {
  if (n.path === p(relPath)) return n;
  for (const c of n.children) {
    const r = findRoute(c, relPath);
    if (r) return r;
  }
  return undefined;
}

test('ignores node_modules, .expo and root ios/android folders', async () => {
  const idx = await loadFixture('basic-app');
  const names = idx.allComponents().map((c) => c.name);
  assert.ok(!names.includes('IgnoredNodeModulesComponent'));
  assert.ok(!names.includes('IgnoredIosComponent'));
  assert.ok(!names.includes('IgnoredExpoComponent'));
  assert.ok(idx.allFiles().every((f) => !f.file.includes('node_modules')));
});

test('route tree: src/app, groups, dynamic, catch-all, special files, platform variants, API routes', async () => {
  const idx = await loadFixture('basic-app');
  assert.equal(idx.appDir(), p('src/app'));
  const tree = idx.routeTree()!;
  assert.ok(tree);
  assert.equal(tree.children[0].kind, 'layout', '_layout sorts first');
  assert.equal(findRoute(tree, 'src/app/(tabs)')!.kind, 'group');
  assert.equal(findRoute(tree, 'src/app/(tabs)/index.tsx')!.url, '/');
  const detail = findRoute(tree, 'src/app/(tabs)/profile/[id].tsx')!;
  assert.equal(detail.dynamic, 'single');
  assert.equal(detail.url, '/profile/[id]');
  assert.equal(findRoute(tree, 'src/app/[...rest].tsx')!.dynamic, 'catchAll');
  assert.equal(findRoute(tree, 'src/app/+not-found.tsx')!.kind, 'notFound');
  assert.equal(findRoute(tree, 'src/app/+html.tsx')!.kind, 'html');
  assert.equal(findRoute(tree, 'src/app/api/hello+api.ts')!.kind, 'api');
  const settings = findRoute(tree, 'src/app/settings.tsx')!;
  assert.deepEqual(settings.platforms, [{ platform: 'ios', file: p('src/app/settings.ios.tsx') }]);
  // only one node for settings + settings.ios
  assert.equal(tree.children.filter((c) => c.segment === 'settings').length, 1);
});

test('root layout: Stack with Screens linked to route files', async () => {
  const idx = await loadFixture('basic-app');
  const info = idx.layoutInfo(p('src/app/_layout.tsx'));
  assert.equal(info.navigator, 'Stack');
  assert.deepEqual(
    info.config.map((c) => [c.usage.tag, c.usage.props.name, c.target && rel(c.target)]),
    [
      ['Stack.Screen', '(tabs)', 'src/app/(tabs)/_layout.tsx'],
      ['Stack.Screen', 'modal', 'src/app/modal.tsx'],
      ['Stack.Screen', '+not-found', 'src/app/+not-found.tsx'],
    ],
  );
  assert.deepEqual(info.config[1].usage.props.options, { expr: "{ presentation: 'modal', title: 'Modal' }" });
});

test('(tabs) layout: NativeTabs found through a rendered component, Triggers + nested Icon/Label/Badge', async () => {
  const idx = await loadFixture('basic-app');
  const info = idx.layoutInfo(p('src/app/(tabs)/_layout.tsx'));
  assert.equal(info.navigator, 'NativeTabs');
  assert.equal(info.navigatorFile, p('src/components/app-tabs.tsx'));
  const triggers = info.config.filter((c) => c.usage.tag === 'NativeTabs.Trigger');
  assert.equal(triggers.length, 4);
  assert.deepEqual(
    triggers.map((t) => [t.usage.props.name, t.target && rel(t.target)]),
    [
      ['index', 'src/app/(tabs)/index.tsx'],
      ['explore', 'src/app/(tabs)/explore.tsx'],
      ['profile', 'src/app/(tabs)/profile/_layout.tsx'],
      ['search', 'src/app/(tabs)/search.tsx'],
    ],
  );
  const home = triggers[0];
  assert.deepEqual(
    home.children.map((c) => [c.usage.tag, c.origin.kind === 'external' && c.origin.package]),
    [
      ['NativeTabs.Trigger.Icon', 'expo-router/native-tabs'],
      ['NativeTabs.Trigger.Label', 'expo-router/native-tabs'],
    ],
  );
  assert.equal(home.children[0].usage.props.sf, 'house.fill');
  assert.equal(home.children[1].usage.text, 'Home');
  assert.equal(triggers[2].children[2].usage.tag, 'NativeTabs.Trigger.Badge');
  const accessory = info.config.find((c) => c.usage.tag === 'NativeTabs.BottomAccessory')!;
  assert.equal(accessory.children[0].origin.kind, 'local');
});

test('nested layout: profile Stack', async () => {
  const idx = await loadFixture('basic-app');
  const info = idx.layoutInfo(p('src/app/(tabs)/profile/_layout.tsx'));
  assert.equal(info.navigator, 'Stack');
  assert.deepEqual(
    info.config.map((c) => c.target && rel(c.target)),
    ['src/app/(tabs)/profile/index.tsx', 'src/app/(tabs)/profile/[id].tsx'],
  );
});

test('SDK 54 style NativeTabs with standalone Icon/Label/Badge (legacy app/ dir)', async () => {
  const idx = await loadFixture('legacy-app');
  const lroot = fixture('legacy-app');
  assert.equal(idx.appDir(), path.join(lroot, 'app'));
  const info = idx.layoutInfo(path.join(lroot, 'app/(tabs)/_layout.tsx'));
  assert.equal(info.navigator, 'NativeTabs');
  const [first, second] = info.config;
  assert.deepEqual(first.children.map((c) => c.usage.tag), ['Label', 'Icon']);
  assert.deepEqual(second.children.map((c) => c.usage.tag), ['Icon', 'Label', 'Badge']);
  assert.deepEqual(second.children[2].origin, {
    kind: 'external',
    key: 'ext:expo-router/unstable-native-tabs#Badge',
    package: 'expo-router/unstable-native-tabs',
    name: 'Badge',
  });
  const root = idx.layoutInfo(path.join(lroot, 'app/_layout.tsx'));
  assert.equal(root.config[1].target, path.join(lroot, 'app/details/[id].tsx'));
  const header = idx.allComponents().find((c) => c.name === 'Header')!;
  assert.equal(idx.usagesOfComponent(header).length, 2, 'baseUrl and @/ alias imports both resolve');
});

test('where-used across barrels (export *, export { default as X }), relative imports and namespace imports', async () => {
  const idx = await loadFixture('basic-app');
  const card = idx.findComponent(p('src/components/Card.tsx'), 'Card')!;
  assert.equal(card.wrapper, 'forwardRef');
  const sites = idx.usagesOfComponent(card).map((s) => `${rel(s.file)}:${s.usage.pos.line + 1}`);
  assert.deepEqual(sites.sort(), [
    'src/app/(tabs)/explore.tsx:10', // relative import
    'src/app/(tabs)/index.tsx:10', // via barrel `export { default as Card }`
    'src/app/(tabs)/index.tsx:9',
    'src/app/(tabs)/profile/[id].tsx:6',
    'src/app/(tabs)/profile/index.tsx:9', // <UI.Card> namespace import
  ]);
  const themed = idx.findComponent(p('src/components/ThemedText.tsx'), 'ThemedText')!;
  assert.equal(themed.wrapper, 'memo');
  assert.equal(idx.usagesOfComponent(themed).length, 2, 'via `export *` barrel and relative import');
  const provider = idx.findComponent(p('src/components/ThemeProvider.tsx'), 'ThemeProvider')!;
  assert.equal(provider.kind, 'class');
  assert.equal(idx.usagesOfComponent(provider).length, 1);
});

test('platform-specific component files share usages', async () => {
  const idx = await loadFixture('basic-app');
  const ios = idx.findComponent(p('src/components/PlatformButton.ios.tsx'), 'PlatformButton')!;
  const android = idx.findComponent(p('src/components/PlatformButton.android.tsx'), 'PlatformButton')!;
  assert.equal(idx.usagesOfComponent(ios).length, 1);
  assert.equal(idx.usagesOfComponent(android).length, 1);
  assert.deepEqual(idx.platformVariants(ios).map((d) => rel(d.file)), ['src/components/PlatformButton.android.tsx']);
});

test('external components: NativeTabs.Trigger / Icon / Label usage sites', async () => {
  const idx = await loadFixture('basic-app');
  const ext = new Map(idx.externalComponents().map((e) => [e.key, e]));
  assert.equal(ext.get('ext:expo-router/native-tabs#NativeTabs.Trigger')!.usages.length, 4);
  assert.equal(ext.get('ext:expo-router/native-tabs#NativeTabs.Trigger.Icon')!.usages.length, 3);
  assert.equal(ext.get('ext:expo-router/native-tabs#NativeTabs.Trigger.Label')!.usages.length, 4);
  assert.equal(ext.get('ext:expo-router#Stack.Screen')!.usages.length, 6);
  assert.ok(ext.has('ext:expo-image#Image'));
  assert.ok(!ext.has('ext:react-native#Card'));
});

test('default-export screen components (incl. memo(Foo) and const + export default)', async () => {
  const idx = await loadFixture('basic-app');
  assert.equal(idx.defaultExportComponent(p('src/app/(tabs)/index.tsx'))!.name, 'HomeScreen');
  assert.equal(idx.defaultExportComponent(p('src/app/(tabs)/profile/index.tsx'))!.name, 'ProfileScreen');
  assert.equal(idx.defaultExportComponent(p('src/app/(tabs)/profile/[id].tsx'))!.name, 'ProfileDetail');
});

test('render tree of a screen', async () => {
  const idx = await loadFixture('basic-app');
  const home = idx.defaultExportComponent(p('src/app/(tabs)/index.tsx'))!;
  const tree = idx.renderTree(home);
  assert.equal(tree.length, 1);
  assert.equal(tree[0].usage.tag, 'ScrollView');
  assert.deepEqual(tree[0].children.map((c) => [c.usage.tag, c.origin.kind]), [
    ['ThemedText', 'local'],
    ['Card', 'local'],
    ['Card', 'local'],
    ['Avatar', 'local'],
    ['Link', 'external'],
  ]);
  assert.equal(
    (tree[0].children[1].origin as { key: string }).key,
    componentKey(p('src/components/Card.tsx'), 'Card'),
  );
});

test('incremental update: setFile / removeFile', async () => {
  const idx = new ProjectIndex(root);
  await idx.indexAll();
  const card = idx.findComponent(p('src/components/Card.tsx'), 'Card')!;
  const before = idx.usagesOfComponent(card).length;
  const newFile = p('src/app/(tabs)/new-screen.tsx');
  idx.setFile(newFile, `import { Card } from '@/components';\nexport default function NewScreen() { return <Card title="x" />; }`);
  assert.equal(idx.usagesOfComponent(card).length, before + 1);
  assert.ok(idx.routeTree()!.children.find((c) => c.segment === '(tabs)')!.children.some((c) => c.segment === 'new-screen'));
  idx.removeFile(newFile);
  assert.equal(idx.usagesOfComponent(card).length, before);
});

test('no Expo Router app dir -> routeTree undefined, components still found', async () => {
  const idx = await loadFixture('no-router');
  assert.equal(idx.appDir(), undefined);
  assert.equal(idx.routeTree(), undefined);
  assert.deepEqual(idx.allComponents().map((c) => c.name), ['App']);
});

test('performance: re-indexing 300 synthetic files stays fast', async () => {
  const idx = new ProjectIndex(root);
  await idx.indexAll();
  const t0 = Date.now();
  for (let i = 0; i < 300; i++) {
    idx.setFile(
      p(`src/generated/Gen${i}.tsx`),
      `import { Card, ThemedText } from '@/components';\nimport { View } from 'react-native';\nexport function Gen${i}() { return <View><Card title="${i}" /><ThemedText>t</ThemedText></View>; }`,
    );
  }
  const card = idx.findComponent(p('src/components/Card.tsx'), 'Card')!;
  assert.equal(idx.usagesOfComponent(card).length, 305);
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0}ms`);
});
