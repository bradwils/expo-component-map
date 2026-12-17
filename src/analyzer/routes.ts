/**
 * Expo Router file-based routing: turn the files under `app/` (or `src/app/`)
 * into a route tree with Expo Router semantics.
 *
 *   app/_layout.tsx            -> layout for "/"
 *   app/(tabs)/index.tsx       -> group "(tabs)" (no URL segment), index route "/"
 *   app/profile/[id].tsx       -> dynamic route "/profile/[id]"
 *   app/[...rest].tsx          -> catch-all
 *   app/+not-found.tsx         -> not-found screen
 *   app/+html.tsx              -> web root HTML
 *   app/api/hello+api.ts       -> API route
 *   app/settings.ios.tsx       -> iOS variant of "settings"
 *
 * Pure Node: no `vscode` import.
 */
import * as path from 'path';
import type { RouteNode, RouteNodeKind } from './model';
import { splitPlatform } from './resolver';

/**
 * Locate the Expo Router root among the known source files. Expo uses `app/`
 * by default and `src/app/` when the project uses a `src` folder.
 */
export function findAppDir(root: string, files: string[]): string | undefined {
  for (const candidate of [path.join(root, 'app'), path.join(root, 'src', 'app')]) {
    const prefix = candidate + path.sep;
    if (files.some((f) => f.startsWith(prefix))) return candidate;
  }
  return undefined;
}

function kindForFile(segment: string): RouteNodeKind {
  if (segment === '_layout') return 'layout';
  if (segment === '+not-found') return 'notFound';
  if (segment === '+html') return 'html';
  if (segment.endsWith('+api')) return 'api';
  if (segment.startsWith('+')) return 'special';
  return 'screen';
}

function dynamicOf(segment: string): RouteNode['dynamic'] {
  if (/^\[\.\.\..+\]$/.test(segment)) return 'catchAll';
  if (/^\[.+\]$/.test(segment)) return 'single';
  return undefined;
}

const isGroup = (segment: string): boolean => /^\(.+\)$/.test(segment);

function joinUrl(parentUrl: string, segment: string): string {
  if (isGroup(segment) || segment === 'index' || segment === '_layout') return parentUrl;
  const clean = segment.endsWith('+api') ? segment.slice(0, -4) : segment;
  return parentUrl === '/' ? `/${clean}` : `${parentUrl}/${clean}`;
}

/** Sort order: `_layout` first, then `index`, then routes, folders, and `+special` files last. */
function rank(n: RouteNode): number {
  if (n.kind === 'layout') return 0;
  if (n.segment === 'index') return 1;
  if (n.kind === 'screen') return 2;
  if (n.kind === 'group' || n.kind === 'directory') return 3;
  if (n.kind === 'api') return 4;
  return 5;
}

function sortTree(n: RouteNode): void {
  n.children.sort((a, b) => rank(a) - rank(b) || a.segment.localeCompare(b.segment));
  n.children.forEach(sortTree);
}

/** Build the route tree for `appDir` from a list of absolute source-file paths. */
export function buildRouteTree(appDir: string, files: string[]): RouteNode {
  const rootNode: RouteNode = { kind: 'directory', segment: path.basename(appDir), path: appDir, url: '/', children: [] };
  const prefix = appDir + path.sep;

  const dirNode = (relDir: string): RouteNode => {
    if (!relDir) return rootNode;
    let cur = rootNode;
    for (const part of relDir.split(path.sep)) {
      let next = cur.children.find((c) => c.segment === part && (c.kind === 'directory' || c.kind === 'group'));
      if (!next) {
        next = {
          kind: isGroup(part) ? 'group' : 'directory',
          segment: part,
          path: path.join(cur.path, part),
          url: joinUrl(cur.url, part),
          dynamic: dynamicOf(part),
          children: [],
        };
        cur.children.push(next);
      }
      cur = next;
    }
    return cur;
  };

  for (const file of files) {
    if (!file.startsWith(prefix)) continue;
    const rel = file.slice(prefix.length);
    const parent = dirNode(path.dirname(rel) === '.' ? '' : path.dirname(rel));
    const { stem, platform } = splitPlatform(path.basename(file));
    const segment = stem;
    let node = parent.children.find((c) => c.segment === segment && c.kind !== 'directory' && c.kind !== 'group');
    if (!node) {
      node = {
        kind: kindForFile(segment),
        segment,
        path: file,
        url: joinUrl(parent.url, segment),
        dynamic: dynamicOf(segment),
        children: [],
      };
      parent.children.push(node);
    }
    if (platform) {
      (node.platforms ??= []).push({ platform, file });
      // If only platform variants exist, `path` points at the first one;
      // a later un-suffixed file takes over below.
    } else {
      node.path = file;
    }
  }
  // Make sure nodes that only have platform files point at one of them
  // and that the un-suffixed file wins when present.
  const fix = (n: RouteNode): void => {
    if (n.platforms && splitPlatform(n.path).platform !== undefined) {
      n.path = n.platforms[0].file;
    }
    n.platforms?.sort((a, b) => a.platform.localeCompare(b.platform));
    n.children.forEach(fix);
  };
  fix(rootNode);
  sortTree(rootNode);
  return rootNode;
}

/**
 * Resolve a navigator screen `name` (as in `<Stack.Screen name="settings/index" />`
 * or `<NativeTabs.Trigger name="(home)" />`) relative to the layout's folder node.
 * Returns the file it points to: a route file, or a folder's `_layout`/`index`.
 */
export function resolveRouteName(dirNode: RouteNode, name: string): string | undefined {
  const parts = name.split('/').filter(Boolean);
  let cur: RouteNode | undefined = dirNode;
  for (let i = 0; i < parts.length && cur; i++) {
    const part = parts[i];
    const isLast = i === parts.length - 1;
    const children: RouteNode[] = cur.children;
    if (isLast) {
      const file = children.find((c) => c.segment === part && c.kind !== 'directory' && c.kind !== 'group');
      if (file) return file.path;
    }
    cur = children.find((c) => c.segment === part && (c.kind === 'directory' || c.kind === 'group'));
  }
  if (!cur || cur === dirNode) return undefined;
  const layout = cur.children.find((c) => c.kind === 'layout');
  const index = cur.children.find((c) => c.segment === 'index');
  // Never a folder (it can't be opened as a document): fall back to the first route file inside.
  return (layout ?? index)?.path ?? firstRouteFile(cur);
}

function firstRouteFile(n: RouteNode): string | undefined {
  const isFolder = (c: RouteNode): boolean => c.kind === 'directory' || c.kind === 'group';
  const file = n.children.find((c) => !isFolder(c));
  if (file) return file.path;
  for (const c of n.children) {
    const f = firstRouteFile(c);
    if (f) return f;
  }
  return undefined;
}
