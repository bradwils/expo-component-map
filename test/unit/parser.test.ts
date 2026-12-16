import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { analyzeFile } from '../../src/analyzer';

const F = '/project/src/Example.tsx';

test('extracts default, named, aliased, namespace and type-only imports', () => {
  const fa = analyzeFile(
    F,
    `import React, { useState } from 'react';
     import { View as RNView, Text } from 'react-native';
     import * as UI from '@/components';
     import type { Props } from './types';
     import './side-effect';`,
  );
  const byLocal = Object.fromEntries(fa.imports.map((i) => [i.local, i]));
  assert.equal(byLocal.React.kind, 'default');
  assert.equal(byLocal.React.imported, 'default');
  assert.equal(byLocal.RNView.imported, 'View');
  assert.equal(byLocal.RNView.source, 'react-native');
  assert.equal(byLocal.UI.kind, 'namespace');
  assert.equal(byLocal.Props.typeOnly, true);
  assert.equal(fa.imports.length, 6);
});

test('extracts re-exports and local exports', () => {
  const fa = analyzeFile(
    F,
    `export * from './a';
     export { B } from './b';
     export { default as C, X as Y } from './c';
     const Z = () => null;
     export { Z as Zed };
     export default Z;`,
  );
  assert.deepEqual(
    fa.reExports.map((r) => [r.kind, r.source, r.exported, r.imported]),
    [
      ['all', './a', undefined, undefined],
      ['named', './b', 'B', 'B'],
      ['named', './c', 'C', 'default'],
      ['named', './c', 'Y', 'X'],
    ],
  );
  assert.deepEqual(
    fa.exports.map((e) => [e.exported, e.local]),
    [
      ['Zed', 'Z'],
      ['default', 'Z'],
    ],
  );
});

test('detects function, arrow, memo, forwardRef, class and anonymous default components', () => {
  const fa = analyzeFile(
    '/project/src/user-card.tsx',
    `import React, { memo, forwardRef } from 'react';
     export function Plain() { return <View />; }
     export const Arrow = () => <View />;
     export const Memoized = memo(function Inner() { return <Text />; });
     export const Forwarded = React.forwardRef((p, ref) => <View ref={ref} />);
     export const Both = memo(forwardRef((p, ref) => <View />));
     export class Klass extends React.Component { render() { return <View />; } }
     export const notAComponent = () => <View />;
     export function helper() { return 1; }
     export default () => <Text>anon</Text>;`,
  );
  const byName = Object.fromEntries(fa.components.map((c) => [c.name, c]));
  assert.deepEqual(Object.keys(byName).sort(), ['Arrow', 'Both', 'Forwarded', 'Klass', 'Memoized', 'Plain', 'UserCard'].sort());
  assert.equal(byName.Plain.kind, 'function');
  assert.equal(byName.Memoized.wrapper, 'memo');
  assert.equal(byName.Forwarded.wrapper, 'forwardRef');
  assert.equal(byName.Both.wrapper, 'memo(forwardRef)');
  assert.equal(byName.Klass.kind, 'class');
  assert.equal(byName.UserCard.anonymous, true);
  assert.deepEqual(fa.exports.find((e) => e.exported === 'default'), { exported: 'default', local: 'UserCard', pos: fa.exports.find((e) => e.exported === 'default')!.pos });
});

test('records JSX usages with member tags, parents, enclosing component, props and text', () => {
  const src = `import { NativeTabs } from 'expo-router/native-tabs';
export default function TabLayout() {
  return (
    <NativeTabs>
      <NativeTabs.Trigger name="index" hidden={false} count={3} onPress={() => go()}>
        <NativeTabs.Trigger.Icon sf="house" />
        <NativeTabs.Trigger.Label>Home</NativeTabs.Trigger.Label>
      </NativeTabs.Trigger>
    </NativeTabs>
  );
}`;
  const fa = analyzeFile('/p/app/(tabs)/_layout.tsx', src);
  assert.deepEqual(
    fa.jsx.map((u) => [u.tag, u.parent, u.enclosing]),
    [
      ['NativeTabs', -1, 'TabLayout'],
      ['NativeTabs.Trigger', 0, 'TabLayout'],
      ['NativeTabs.Trigger.Icon', 1, 'TabLayout'],
      ['NativeTabs.Trigger.Label', 1, 'TabLayout'],
    ],
  );
  const trigger = fa.jsx[1];
  assert.equal(trigger.props.name, 'index');
  assert.equal(trigger.props.hidden, false);
  assert.equal(trigger.props.count, 3);
  assert.deepEqual(trigger.props.onPress, { expr: '() => go()' });
  assert.deepEqual(trigger.pos, { line: 4, col: 7 });
  assert.equal(fa.jsx[3].text, 'Home');
});

test('JSX inside props and nested components get the right parent / enclosing component', () => {
  const fa = analyzeFile(
    F,
    `function Screen() {
       const Row = () => <Text />;
       return <List renderItem={() => <Row />} header={<Header />} />;
     }`,
  );
  const tags = Object.fromEntries(fa.jsx.map((u) => [u.tag, u]));
  assert.equal(tags.Text.enclosing, 'Row');
  assert.equal(tags.Text.parent, -1);
  assert.equal(tags.Row.parent, tags.List.index);
  assert.equal(tags.Header.parent, tags.List.index);
  assert.equal(tags.List.enclosing, 'Screen');
  assert.ok(fa.components.some((c) => c.name === 'Row'));
});

test('parses plain .js files containing JSX', () => {
  const fa = analyzeFile('/p/App.js', `export default function App() { return <View><Text>hi</Text></View>; }`);
  assert.equal(fa.components[0].name, 'App');
  assert.equal(fa.jsx.length, 2);
  assert.equal(fa.parseErrors, 0);
});
