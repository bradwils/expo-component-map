import * as assert from 'assert/strict';
import { test } from 'node:test';
import * as zlib from 'zlib';
import { collectStack, fiberName, flattenStyle, type FiberLike } from '../../src/live/fiber';
import { appendSourceUrl, injectScriptTag, responseHeaders, rewriteBody, rewriteKind, SCRIPT_TAG } from '../../src/live/inject';
import { creationFrame, parseFrame } from '../../src/live/stack';

test('injectScriptTag: before </head>, once', () => {
  const out = injectScriptTag('<html><head><title>x</title></head><body></body></html>');
  assert.equal(out, `<html><head><title>x</title>${SCRIPT_TAG}</head><body></body></html>`);
  assert.equal(injectScriptTag(out), out);
  assert.equal(injectScriptTag('<body class="a"><p>'), `<body class="a">${SCRIPT_TAG}<p>`);
});

test('rewriteBody: gzip HTML is decoded, injected, content-length fixed', () => {
  const html = '<html><head></head><body>hi</body></html>';
  const r = rewriteBody('html', zlib.gzipSync(html), { 'content-encoding': 'gzip', 'content-length': '99', etag: 'x' }, 'http://h/');
  assert.equal(r.body.toString(), injectScriptTag(html));
  assert.equal(r.headers['content-encoding'], undefined);
  assert.equal(r.headers['content-length'], String(r.body.length));
});

test('appendSourceUrl and rewriteKind', () => {
  assert.equal(appendSourceUrl('a()', 'http://h/x.bundle'), 'a()\n//# sourceURL=http://h/x.bundle\n');
  assert.equal(appendSourceUrl('a()\n//# sourceURL=y', 'z'), 'a()\n//# sourceURL=y');
  assert.equal(rewriteKind('GET', '/src/app/(tabs)/browse.bundle?platform=web&modulesOnly=true', 'application/javascript'), 'bundle');
  assert.equal(rewriteKind('GET', '/node_modules/expo-router/entry.bundle?platform=web', 'application/javascript'), undefined);
  assert.equal(rewriteKind('GET', '/browse', 'text/html; charset=utf-8'), 'html');
});

test('responseHeaders drops X-Frame-Options and frame-ancestors', () => {
  const h = responseHeaders({ 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
  assert.deepEqual(h, { 'content-security-policy': "default-src 'self'" });
});

test('parseFrame: V8 frames incl. parentheses in URLs and eval frames', () => {
  assert.deepEqual(parseFrame('    at t2 (http://127.0.0.1:5/src/app/(tabs)/browse.bundle?x=1:23792:49)'), {
    methodName: 't2',
    file: 'http://127.0.0.1:5/src/app/(tabs)/browse.bundle?x=1',
    line: 23792,
    column: 49,
  });
  assert.equal(parseFrame('    at t2 (eval at <anonymous> (http://h/e.bundle:1:2), <anonymous>:3:4)')?.file, '<anonymous>');
  assert.deepEqual(parseFrame('Card@http://h/a.bundle:10:5'), { methodName: 'Card', file: 'http://h/a.bundle', line: 10, column: 5 });
  assert.equal(parseFrame('Error: react-stack-top-frame'), undefined);
});

test('creationFrame skips React and JSX factory frames', () => {
  const stack = [
    'Error: react-stack-top-frame',
    '    at exports.jsxs (http://h/e.bundle:1701:29)',
    '    at CategoryChip (http://h/b.bundle:23925:38)',
    '    at Object.react_stack_bottom_frame (http://h/e.bundle:92353:20)',
  ].join('\n');
  assert.equal(creationFrame(stack)?.methodName, 'CategoryChip');
});

// A mocked fiber chain: Text (host div) <- Text <- Pressable(forwardRef) <- Pressable(memo) <- CategoryChip <- div <- ScrollView <- CategoryRow
function chain(): FiberLike {
  const mk = (tag: number, type: unknown, extra: Partial<FiberLike> = {}): FiberLike => ({ tag, type, return: null, child: null, sibling: null, ...extra });
  const stack = (fn: string, line: number) => ({ stack: `Error: react-stack-top-frame\n    at exports.jsx (http://h/e.bundle:1:1)\n    at ${fn} (http://h/b.bundle:${line}:5)` });
  const row = mk(0, function CategoryRow() {});
  const scroll = mk(1, function ScrollView() {}, { return: row, _debugOwner: row, _debugStack: stack('CategoryRow', 21) });
  const div = mk(5, 'div', { return: scroll, _debugOwner: scroll });
  const chip = mk(0, function CategoryChip() {}, { return: div, _debugOwner: row, _debugStack: stack('CategoryRow', 23), memoizedProps: { label: 'Coffee', onPress: () => 0 } });
  const render = function Pressable() {};
  const memo = mk(14, { type: { render } }, { return: chip, _debugOwner: chip, _debugStack: stack('CategoryChip', 15), memoizedProps: { style: [{ flexDirection: 'row' }, false, { gap: 6 }] } });
  const fwd = mk(11, { render }, { return: memo, _debugOwner: memo });
  const text = mk(0, function Text() {}, { return: fwd, _debugOwner: chip, _debugStack: stack('CategoryChip', 20), memoizedProps: { children: 'Coffee' } });
  return mk(5, 'div', { return: text, _debugOwner: text });
}

test('collectStack: user components and primitives written in user JSX, wrappers merged', () => {
  const rows = collectStack(chain(), { userNames: new Set(['CategoryChip', 'CategoryRow']), showLibrary: false }).map((e) => e.row);
  assert.deepEqual(rows.map((r) => `${r.kind}:${r.name}`), ['primitive:Text', 'primitive:Pressable', 'user:CategoryChip', 'primitive:ScrollView', 'user:CategoryRow']);
  assert.equal(rows[0].text, 'Coffee');
  assert.equal(rows[1].frame?.line, 15);
  assert.deepEqual(rows[1].style, { flexDirection: 'row', gap: '6' });
  assert.equal(rows[2].frame?.line, 23);
  assert.equal(rows[2].defFrame?.line, 20);
  assert.match(rows[2].props ?? '', /label="Coffee" onPress=ƒ/);
  const all = collectStack(chain(), { userNames: new Set(['CategoryChip', 'CategoryRow']), showLibrary: true });
  assert.ok(all.some((e) => e.row.kind === 'host'));
});

test('fiberName strips expo-router route suffix; flattenStyle', () => {
  const f: FiberLike = { tag: 0, type: Object.assign(() => 0, { displayName: 'TabLayout(./(tabs)/_layout.tsx)' }), return: null, child: null, sibling: null };
  assert.equal(fiberName(f), 'TabLayout');
  assert.deepEqual(flattenStyle([{ a: 1 }, [{ b: 'x' }, null], { a: 2 }]), { a: '2', b: 'x' });
});
