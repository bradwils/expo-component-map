/**
 * A flat, JSON-serializable graph of the whole project:
 *
 *   route folders/files --routeChild--> child routes and _layout files
 *   _layout             --navigatorChild--> route a Trigger/Screen `name` points to
 *   route / layout file --uses--> the component it default-exports ("screen")
 *   component           --renders--> component / external package component
 *
 * Intended for visualizations such as a pan/zoom webview map.
 * Pure Node: no `vscode` import.
 */
import * as path from 'path';
import { componentId, componentKey, enclosingIdOf, type Origin, type RouteNode } from './model';
import type { ProjectIndex } from './project';

export type GraphNodeKind = 'route' | 'layout' | 'screen' | 'component' | 'external';
export type GraphEdgeKind = 'renders' | 'routeChild' | 'navigatorChild' | 'uses';

export interface GraphNode {
  id: string;
  kind: GraphNodeKind;
  label: string;
  /** Absolute file path, when the node lives in a workspace file. */
  file?: string;
  /** 0-based position. */
  line?: number;
  col?: number;
  meta?: Record<string, string | number | boolean>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
  /** For `renders`: how many JSX elements in `from` render `to`. For `navigatorChild`: the JSX tag (e.g. `NativeTabs.Trigger`). */
  meta?: Record<string, string | number | boolean>;
}

export interface ProjectGraph {
  root: string;
  appDir?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

/** Node id helpers (stable across rebuilds). */
export const graphIds = {
  route: (p: string): string => `route:${p}`,
  origin: (o: Origin): string => o.key,
};

export function buildGraph(index: ProjectIndex): ProjectGraph {
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const edgeSet = new Map<string, GraphEdge>();
  const rel = (f: string): string => path.relative(index.root, f);

  const addNode = (n: GraphNode): void => {
    const existing = nodes.get(n.id);
    // A more specific kind wins (e.g. a component later recognised as a screen).
    if (!existing || (existing.kind === 'component' && n.kind === 'screen')) nodes.set(n.id, n);
  };
  const addEdge = (from: string, to: string, kind: GraphEdgeKind, meta?: GraphEdge['meta']): void => {
    const k = `${from}\0${to}\0${kind}`;
    const e = edgeSet.get(k);
    if (e) {
      if (kind === 'renders' && e.meta) e.meta.count = Number(e.meta.count ?? 1) + 1;
      return;
    }
    const edgeMeta = kind === 'renders' ? { count: 1, ...meta } : meta;
    const edge: GraphEdge = edgeMeta ? { from, to, kind, meta: edgeMeta } : { from, to, kind };
    edgeSet.set(k, edge);
    edges.push(edge);
  };

  // ---- Local components
  for (const def of index.allComponents()) {
    addNode({
      id: componentKey(def.file, componentId(def)),
      kind: 'component',
      label: def.name,
      file: def.file,
      line: def.pos.line,
      col: def.pos.col,
      meta: { relativePath: rel(def.file), ...(def.wrapper ? { wrapper: def.wrapper } : {}) },
    });
  }

  // ---- Routes
  const tree = index.routeTree();
  const visit = (n: RouteNode, parentId: string | undefined): void => {
    const isFolder = n.kind === 'directory' || n.kind === 'group';
    const id = graphIds.route(n.path);
    addNode({
      id,
      kind: n.kind === 'layout' ? 'layout' : 'route',
      label: isFolder ? `${n.segment}/` : n.segment,
      ...(isFolder ? {} : { file: n.path, line: 0, col: 0 }),
      meta: { routeKind: n.kind, url: n.url, ...(n.dynamic ? { dynamic: n.dynamic } : {}) },
    });
    if (parentId) addEdge(parentId, id, 'routeChild');
    if (!isFolder) {
      const screen = index.defaultExportComponent(n.path);
      if (screen) {
        const sid = componentKey(screen.file, componentId(screen));
        addNode({
          id: sid,
          kind: 'screen',
          label: screen.name,
          file: screen.file,
          line: screen.pos.line,
          col: screen.pos.col,
          meta: { relativePath: rel(screen.file), route: n.url },
        });
        addEdge(id, sid, 'uses');
      }
    }
    if (n.kind === 'layout') {
      const info = index.layoutInfo(n.path);
      if (info.navigator !== 'None') {
        const node = nodes.get(id)!;
        node.meta = { ...node.meta, navigator: info.navigator };
      }
      const walk = (cfg: typeof info.config): void => {
        for (const c of cfg) {
          if (c.target) addEdge(id, graphIds.route(c.target), 'navigatorChild', { tag: c.usage.tag, name: String(c.usage.props.name) });
          walk(c.children);
        }
      };
      walk(info.config);
    }
    n.children.forEach((c) => visit(c, id));
  };
  if (tree) visit(tree, undefined);

  // ---- Render edges
  for (const fa of index.allFiles()) {
    for (const u of fa.jsx) {
      if (!u.enclosing) continue;
      const origin = index.resolveUsage(fa.file, u);
      if (origin.kind === 'intrinsic' || origin.kind === 'unknown') continue;
      const from = componentKey(fa.file, enclosingIdOf(u)!);
      if (!nodes.has(from)) continue;
      if (origin.kind === 'external') {
        addNode({ id: origin.key, kind: 'external', label: origin.name, meta: { package: origin.package } });
      } else if (!nodes.has(origin.key)) {
        continue;
      }
      addEdge(from, origin.key, 'renders');
    }
  }

  // navigatorChild targets may reference folders' index files etc.; drop edges to missing nodes.
  const valid = edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));
  const appDir = index.appDir();
  return { root: index.root, ...(appDir ? { appDir } : {}), nodes: [...nodes.values()], edges: valid };
}
