/**
 * Reading React's fiber tree (development builds). Pure and DOM-free so it
 * can be unit-tested with hand-made fiber chains; the in-page inspector
 * passes real fibers (found via the `__reactFiber$…` key on DOM nodes).
 *
 * Filtering rule (the important bit): a fiber is shown when it is
 *   - a component defined in the workspace (`user`), or
 *   - written directly in user JSX, i.e. its `_debugOwner` is a user component
 *     (`primitive`: the `<Pressable>` / `<Text>` / `<ScrollView>` you typed).
 * Everything else (react-native-web / expo-router internals, DOM nodes) is
 * only shown with `showLibrary`.
 */
import type { RawFrame, RawRow, RowKind } from './protocol';
import { creationFrame } from './stack';

export interface FiberLike {
  tag: number;
  type: unknown;
  key?: string | null;
  return: FiberLike | null;
  child: FiberLike | null;
  sibling: FiberLike | null;
  alternate?: FiberLike | null;
  stateNode?: unknown;
  memoizedProps?: Record<string, unknown> | null;
  _debugOwner?: FiberLike | null;
  _debugStack?: { stack?: string } | null;
}

export const TAG = {
  FunctionComponent: 0,
  ClassComponent: 1,
  HostRoot: 3,
  HostComponent: 5,
  HostText: 6,
  ForwardRef: 11,
  MemoComponent: 14,
  SimpleMemoComponent: 15,
  HostHoistable: 26,
  HostSingleton: 27,
} as const;

const COMPONENT_TAGS = new Set<number>([TAG.FunctionComponent, TAG.ClassComponent, TAG.ForwardRef, TAG.MemoComponent, TAG.SimpleMemoComponent]);
const HOST_TAGS = new Set<number>([TAG.HostComponent, TAG.HostHoistable, TAG.HostSingleton]);

export const isComponent = (f: FiberLike): boolean => COMPONENT_TAGS.has(f.tag);
export const isHost = (f: FiberLike): boolean => HOST_TAGS.has(f.tag);

type Named = { displayName?: unknown; name?: unknown; render?: unknown; type?: unknown };

function nameOfType(t: unknown, depth = 0): string | undefined {
  if (depth > 3 || t == null) return undefined;
  if (typeof t === 'string') return t;
  if (typeof t === 'function' || typeof t === 'object') {
    const n = t as Named;
    if (typeof n.displayName === 'string' && n.displayName) return n.displayName;
    if (typeof t === 'function' && typeof n.name === 'string' && n.name) return n.name;
    if (n.render) return nameOfType(n.render, depth + 1); // forwardRef
    if (n.type) return nameOfType(n.type, depth + 1); // memo
  }
  return undefined;
}

// expo-router names route components `TabLayout(./(tabs)/_layout.tsx)`.
const ROUTE_DISPLAY_NAME = /^([A-Za-z_$][\w$]*)\(\.\/.*\)$/;

/** Display name of a component or host fiber; undefined for providers, fragments, roots... */
export function fiberName(f: FiberLike): string | undefined {
  if (isHost(f)) return typeof f.type === 'string' ? f.type : undefined;
  if (!isComponent(f)) return undefined;
  const n = nameOfType(f.type) ?? 'Anonymous';
  return ROUTE_DISPLAY_NAME.exec(n)?.[1] ?? n;
}

const sameFiber = (a: FiberLike | null | undefined, b: FiberLike): boolean => !!a && (a === b || a === b.alternate);

export function isUserFiber(f: FiberLike | null | undefined, userNames: ReadonlySet<string>): boolean {
  if (!f || !isComponent(f)) return false;
  const n = fiberName(f);
  return !!n && userNames.has(n);
}

export function classify(f: FiberLike, userNames: ReadonlySet<string>): RowKind {
  if (isHost(f)) return 'host';
  if (isUserFiber(f, userNames)) return 'user';
  return isUserFiber(f._debugOwner, userNames) ? 'primitive' : 'library';
}

/** Whether a row of this kind is listed with the given option. Host nodes only show with showLibrary. */
export function isVisible(kind: RowKind, showLibrary: boolean, ownerIsUser: boolean): boolean {
  if (showLibrary) return true;
  if (kind === 'user' || kind === 'primitive') return true;
  return kind === 'host' && ownerIsUser;
}

// ---------------------------------------------------------------------------
// Props / style summaries
// ---------------------------------------------------------------------------

const SKIP_PROPS = new Set(['children', 'style', 'key', 'ref', 'contentContainerStyle']);

function short(v: unknown, max = 28): string {
  if (typeof v === 'string') return JSON.stringify(v.length > max ? `${v.slice(0, max - 1)}…` : v);
  if (typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined) return String(v);
  if (typeof v === 'function') return 'ƒ';
  if (Array.isArray(v)) return `[${v.length}]`;
  if (typeof v === 'object' && v && '$$typeof' in v) return '<…/>';
  return '{…}';
}

export function summarizeProps(props: Record<string, unknown> | null | undefined, max = 6): string | undefined {
  if (!props) return undefined;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    if (SKIP_PROPS.has(k) || v === undefined) continue;
    if (parts.length >= max) {
      parts.push('…');
      break;
    }
    parts.push(`${k}=${short(v)}`);
  }
  return parts.length ? parts.join(' ') : undefined;
}

export function textChild(props: Record<string, unknown> | null | undefined): string | undefined {
  const c = props?.children;
  const parts = (Array.isArray(c) ? c : [c]).filter((x) => typeof x === 'string' || typeof x === 'number');
  if (!parts.length) return undefined;
  const s = parts.join('').trim();
  if (!s) return undefined;
  return s.length > 40 ? `${s.slice(0, 39)}…` : s;
}

function styleValue(v: unknown): string | undefined {
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v && typeof v === 'object') {
    try {
      const s = JSON.stringify(v);
      return s.length > 60 ? `${s.slice(0, 59)}…` : s;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Flatten a React Native style prop (nested arrays of objects, falsy entries) into one object. */
export function flattenStyle(style: unknown, max = 16): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  const visit = (s: unknown, depth: number): void => {
    if (!s || depth > 8) return;
    if (Array.isArray(s)) {
      s.forEach((x) => visit(x, depth + 1));
      return;
    }
    if (typeof s !== 'object') return;
    for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
      const sv = styleValue(v);
      if (sv === undefined) continue;
      if (!(k in out)) {
        if (count >= max) continue;
        count++;
      }
      out[k] = sv;
    }
  };
  visit(style, 0);
  return count ? out : undefined;
}

// ---------------------------------------------------------------------------
// Stack of a hovered element
// ---------------------------------------------------------------------------

export interface StackEntry {
  fiber: FiberLike;
  row: RawRow;
}

export interface StackOptions {
  userNames: ReadonlySet<string>;
  showLibrary: boolean;
  maxRows?: number;
}

function frameOf(f: FiberLike | null | undefined): RawFrame | undefined {
  try {
    return creationFrame(f?._debugStack?.stack);
  } catch {
    return undefined;
  }
}

/**
 * Walk from `start` up to the root and return the visible components,
 * innermost first. Adjacent fibers with the same name (memo + forwardRef
 * wrappers of one component) are merged into the outer one, which carries the
 * JSX creation site.
 */
export function collectStack(start: FiberLike, opts: StackOptions): StackEntry[] {
  const { userNames, showLibrary, maxRows = 80 } = opts;
  const walked: FiberLike[] = [];
  const out: StackEntry[] = [];
  for (let f: FiberLike | null = start; f && out.length < maxRows; f = f.return) {
    walked.push(f);
    const name = fiberName(f);
    if (!name) continue;
    const kind = classify(f, userNames);
    const ownerIsUser = isUserFiber(f._debugOwner, userNames);
    if (!isVisible(kind, showLibrary, ownerIsUser)) continue;

    const props = f.memoizedProps ?? undefined;
    const row: RawRow = {
      id: 0,
      name,
      kind,
      tag: f.tag,
      owner: f._debugOwner ? fiberName(f._debugOwner) : undefined,
      frame: frameOf(f),
      props: isHost(f) ? undefined : summarizeProps(props),
      text: textChild(props),
      style: flattenStyle(props?.style),
    };
    if (kind === 'user') {
      // A JSX site inside this component's render: any fiber below it on the path that it owns.
      const owned = walked.find((w) => w !== f && sameFiber(w._debugOwner, f));
      row.defFrame = frameOf(owned);
    }
    const prev = out[out.length - 1];
    // memo(forwardRef(Pressable)) is two fibers, parent and direct child, with one name.
    // (Two nested <View>s are not merged: a DOM node sits between them.)
    if (prev && prev.row.name === name && !isHost(f) && isComponent(prev.fiber) && sameFiber(prev.fiber.return, f)) {
      // Merge the inner wrapper into the outer fiber, which carries the JSX creation site.
      row.style ??= prev.row.style;
      row.text ??= prev.row.text;
      row.defFrame ??= prev.row.defFrame;
      out[out.length - 1] = { fiber: f, row };
      continue;
    }
    out.push({ fiber: f, row });
  }
  out.forEach((e, i) => (e.row.id = i));
  return out;
}

/** The nearest fiber at or above `f` that would be shown (the thing to highlight). */
export function nearestVisible(f: FiberLike | null, opts: StackOptions): FiberLike | undefined {
  return collectStack(f as FiberLike, { ...opts, maxRows: 1 })[0]?.fiber;
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

/** First host descendants of a fiber (its DOM nodes), not descending into host nodes. */
export function hostNodes(f: FiberLike, limit = 64): unknown[] {
  if (isHost(f)) return f.stateNode ? [f.stateNode] : [];
  const out: unknown[] = [];
  const stack: FiberLike[] = [];
  if (f.child) stack.push(f.child);
  while (stack.length && out.length < limit) {
    const n = stack.pop()!;
    if (n.sibling) stack.push(n.sibling);
    if (isHost(n)) {
      if (n.stateNode) out.push(n.stateNode);
    } else if (n.child) {
      stack.push(n.child);
    }
  }
  return out;
}

/** The current HostRoot fiber of the tree `f` belongs to. */
export function rootOf(f: FiberLike): FiberLike | undefined {
  let n: FiberLike | null = f;
  while (n && n.tag !== TAG.HostRoot) n = n.return;
  const current = (n?.stateNode as { current?: FiberLike } | undefined)?.current;
  return current ?? n ?? undefined;
}

/** Depth-first visit of the subtree; return false from `visit` to skip children. */
export function walkTree(root: FiberLike, visit: (f: FiberLike, depth: number) => boolean | void, limit = 20000): void {
  const stack: [FiberLike, number][] = [[root, 0]];
  let seen = 0;
  while (stack.length && seen++ < limit) {
    const [f, d] = stack.pop()!;
    if (f.sibling) stack.push([f.sibling, d]);
    if (visit(f, d) !== false && f.child) stack.push([f.child, d + 1]);
  }
}
