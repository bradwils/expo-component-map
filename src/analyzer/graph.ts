/**
 * A flat, JSON-serializable graph of the whole project:
 *
 *   route folders/files --routeChild--> child routes and _layout files
 *   _layout             --navigatorChild--> route a Trigger/Screen `name` points to
 *   route / layout file --uses--> the component it default-exports ("screen")
 *   component           --renders--> component / external package component
 *                        (`meta.reference`/`meta.prop` when passed as a prop: `ItemSeparatorComponent={Sep}`)
 *   _layout             --config--> navigator element (`<NativeTabs>`, kind `navigator`)
 *   navigator / element --config--> its JSX children (`NativeTabs.Trigger`, `…Icon`, kind `element`)
 *   element             --opens--> the route a `name="…"` prop points to
 *
 * Intended for visualizations such as a pan/zoom webview map.
 * Pure Node: no `vscode` import.
 */
import * as path from 'path';
import { componentId, componentKey, enclosingIdOf, type JsxUsage, type Origin, type PropValue, type RouteNode } from './model';
import type { GraphEdge, GraphEdgeKind, GraphNode, ProjectGraph } from './graphTypes';
import type { ProjectIndex } from './project';

export type { GraphNodeKind, GraphEdgeKind, GraphNode, GraphEdge, ProjectGraph } from './graphTypes';

/** Node id helpers (stable across rebuilds). */
export const graphIds = {
  route: (p: string): string => `route:${p}`,
  origin: (o: Origin): string => o.key,
  navigator: (layoutFile: string): string => `nav:${layoutFile}`,
  element: (file: string, usage: JsxUsage): string => `el:${file}:${usage.index}`,
};

function propText(v: PropValue): string {
  const s = typeof v === 'object' ? v.expr : JSON.stringify(v);
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}

/** Literal-ish props as `prop:<name>` meta entries (strings are JSON-quoted, expressions are source text). */
function propsMeta(usage: JsxUsage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(usage.props)) out[`prop:${k}`] = propText(v);
  return out;
}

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
      if (info.navigatorUsage && info.navigatorFile) {
        const navId = graphIds.navigator(n.path);
        const nu = info.navigatorUsage;
        addNode({
          id: navId,
          kind: 'navigator',
          label: nu.tag,
          file: info.navigatorFile,
          line: nu.pos.line,
          col: nu.pos.col,
          meta: {
            navigator: info.navigator,
            relativePath: rel(info.navigatorFile),
            ...(nu.enclosing ? { hostComponent: componentKey(info.navigatorFile, enclosingIdOf(nu)!) } : {}),
            ...(info.navigatorOrigin ? { originKey: info.navigatorOrigin.key } : {}),
            ...propsMeta(nu),
          },
        });
        addEdge(id, navId, 'config');
      }
      const walk = (cfg: typeof info.config, parent: string): void => {
        for (const c of cfg) {
          const elId = graphIds.element(c.file, c.usage);
          addNode({
            id: elId,
            kind: 'element',
            label: c.usage.tag,
            file: c.file,
            line: c.usage.pos.line,
            col: c.usage.pos.col,
            meta: {
              relativePath: rel(c.file),
              originKey: c.origin.key,
              ...(c.usage.text ? { text: c.usage.text } : {}),
              ...propsMeta(c.usage),
            },
          });
          addEdge(parent, elId, 'config');
          if (c.target) {
            addEdge(id, graphIds.route(c.target), 'navigatorChild', { tag: c.usage.tag, name: String(c.usage.props.name) });
            addEdge(elId, graphIds.route(c.target), 'opens');
          }
          walk(c.children, elId);
        }
      };
      if (info.navigatorUsage) walk(info.config, graphIds.navigator(n.path));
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
    // Components passed by reference (`component={X}`, `ItemSeparatorComponent={Sep}`) are rendered by
    // the receiving component, but for a map they belong to the component that wires them up.
    for (const site of index.referencesIn(fa.file)) {
      const { usage, origin } = site;
      if (!usage.enclosing) continue;
      const from = componentKey(fa.file, enclosingIdOf(usage)!);
      if (!nodes.has(from)) continue;
      if (origin.kind === 'external') {
        addNode({ id: origin.key, kind: 'external', label: origin.name, meta: { package: origin.package } });
      } else if (!nodes.has(origin.key)) {
        continue;
      }
      addEdge(from, origin.key, 'renders', { reference: true, prop: site.prop ?? '' });
    }
  }

  // navigatorChild targets may reference folders' index files etc.; drop edges to missing nodes.
  const valid = edges.filter((e) => nodes.has(e.from) && nodes.has(e.to));
  const appDir = index.appDir();
  return { root: index.root, ...(appDir ? { appDir } : {}), nodes: [...nodes.values()], edges: valid };
}
