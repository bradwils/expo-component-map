import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as path from 'path';
import { ModuleResolver, canonicalModule, splitPlatform } from '../../src/analyzer';
import { fixture } from './helpers';

const root = fixture('basic-app');
const from = path.join(root, 'src/app/(tabs)/index.tsx');
const r = new ModuleResolver(root);

test('relative imports with extension and index resolution', () => {
  assert.deepEqual(r.resolve(from, '../../components/Card'), { kind: 'file', file: path.join(root, 'src/components/Card.tsx') });
  assert.deepEqual(r.resolve(from, '../../components'), { kind: 'file', file: path.join(root, 'src/components/index.ts') });
});

test('tsconfig paths alias (@/*), and the more specific @/assets/* wins', () => {
  assert.deepEqual(r.resolve(from, '@/components'), { kind: 'file', file: path.join(root, 'src/components/index.ts') });
  assert.deepEqual(r.resolve(from, '@/assets/Logo'), { kind: 'file', file: path.join(root, 'assets/Logo.tsx') });
});

test('platform extensions: un-suffixed file wins, otherwise a platform variant', () => {
  const comp = path.join(root, 'src/components');
  assert.equal((r.resolve(from, '@/components/app-tabs') as { file: string }).file, path.join(comp, 'app-tabs.tsx'));
  assert.equal((r.resolve(from, '@/components/PlatformButton') as { file: string }).file, path.join(comp, 'PlatformButton.ios.tsx'));
});

test('bare specifiers are external packages (full specifier kept)', () => {
  assert.deepEqual(r.resolve(from, 'expo-router/native-tabs'), { kind: 'external', package: 'expo-router/native-tabs' });
  assert.deepEqual(r.resolve(from, 'react-native'), { kind: 'external', package: 'react-native' });
});

test('baseUrl resolution (legacy fixture)', () => {
  const lroot = fixture('legacy-app');
  const lr = new ModuleResolver(lroot);
  const f = path.join(lroot, 'app/(tabs)/index.tsx');
  assert.deepEqual(lr.resolve(f, 'components/Header'), { kind: 'file', file: path.join(lroot, 'components/Header.tsx') });
  assert.deepEqual(lr.resolve(f, '@/components/Header'), { kind: 'file', file: path.join(lroot, 'components/Header.tsx') });
});

test('splitPlatform / canonicalModule', () => {
  assert.deepEqual(splitPlatform('/a/Button.ios.tsx'), { stem: '/a/Button', platform: 'ios', ext: '.tsx' });
  assert.equal(canonicalModule('/a/Button.android.js'), '/a/Button');
  assert.equal(canonicalModule('/a/Button.tsx'), '/a/Button');
});
