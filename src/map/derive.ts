/**
 * Pure functions that turn the flat project graph (`buildGraph`) into the two
 * pictures the Map webview draws:
 *
 * - App structure: a lazily expanded tree
 *   layout -> navigator -> Triggers/Screens (-> Icon/Label/Badge) -> route -> screen's components.
 *   Shared components appear once under every parent that renders them.
 * - Focus: one component's neighbourhood as a small DAG (who renders it, up to
 *   the route that hosts it, and what it renders, two levels down).
 *
 * Runs in both the extension host (unit tests) and the webview bundle, so it
 * must not import Node or VS Code modules. Only type imports from the analyzer.
 */
import type { GraphEdge, GraphEdgeKind, GraphNode, GraphNodeKind, ProjectGraph } from '../analyzer/graphTypes';

export interface MapOptions {
  /** Show components that come from packages (expo-router, expo-image, …). */
  showExternal: boolean;
  /** Hide react-native / react primitives (View, Text, Pressable, Fragment, …). */
  hidePrimitives: boolean;
  /** In App structure, hide routes directly under app/ that have nothing under them (stubs). */
  hideRootStubs: boolean;
}

export const DEFAULT_OPTIONS: MapOptions = { showExternal: true, hidePrimitives: true, hideRootStubs: false };

/** `folder` = a route folder without its own layout; `more` = "N more…" placeholder. */
export type ViewKind = GraphNodeKind | 'folder' | 'more';
/** `implicit` = a route the navigator picks up without a Screen/Trigger for it; `instance` = a JSX element that is an instance of a package component. */
export type ViewEdgeKind = Exclude<GraphEdgeKind, 'navigatorChild' | 'routeChild'> | 'implicit' | 'instance' | 'child' | 'more';

const PRIMITIVE_PACKAGES = new Set(['react-native', 'react', 'react-native-web']);

/** True for building blocks such as `View`, `Text`, `Pressable`, `ScrollView`, `Fragment`. */
export function isPrimitive(n: GraphNode): boolean {
  if (n.kind !== 'external') return false;
  const pkg = String(n.meta?.package ?? '');
  if (PRIMITIVE_PACKAGES.has(pkg)) return true;
  return pkg.startsWith('react-native-reanimated') && /^Animated\./.test(n.label);
}

/** Whether a rendered component should be drawn with the current toggles. */
export function passesFilter(n: GraphNode, opts: MapOptions): boolean {
  if (n.kind !== 'external') return true;
  if (!opts.showExternal) return false;
  return !(opts.hidePrimitives && isPrimitive(n));
}

function basename(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

/** Adjacency lists and lookups over a ProjectGraph. */
export class GraphIndex {
  readonly nodes = new Map<string, GraphNode>();
  private readonly outEdges = new Map<string, GraphEdge[]>();
  private readonly inEdges = new Map<string, GraphEdge[]>();
  /** originKey (package component) -> element nodes that are instances of it. */
  private readonly instances = new Map<string, string[]>();

  constructor(readonly graph: ProjectGraph) {
    for (const n of graph.nodes) {
      this.nodes.set(n.id, n);
      if (n.kind === 'element' && typeof n.meta?.originKey === 'string') {
        const list = this.instances.get(n.meta.originKey) ?? [];
        list.push(n.id);
        this.instances.set(n.meta.originKey, list);
      }
    }
    for (const e of graph.edges) {
      (this.outEdges.get(e.from) ?? this.outEdges.set(e.from, []).get(e.from)!).push(e);
      (this.inEdges.get(e.to) ?? this.inEdges.set(e.to, []).get(e.to)!).push(e);
    }
  }

  out(id: string, kind?: GraphEdgeKind): GraphEdge[] {
    const l = this.outEdges.get(id) ?? [];
    return kind ? l.filter((e) => e.kind === kind) : l;
  }

  in(id: string, kind?: GraphEdgeKind): GraphEdge[] {
    const l = this.inEdges.get(id) ?? [];
    return kind ? l.filter((e) => e.kind === kind) : l;
  }

  instancesOf(id: string): string[] {
    return this.instances.get(id) ?? [];
  }

  /** Number of distinct components that render `id`. */
  usedInCount(id: string): number {
    return new Set(this.in(id, 'renders').map((e) => e.from)).size + this.instancesOf(id).length;
  }

  /** Number of distinct components `id` renders (for a route: what its screen renders). */
  rendersCount(id: string): number {
    const screen = this.screenOf(id);
    return new Set(this.out(screen ?? id, 'renders').map((e) => e.to)).size;
  }

  /** The component a route/layout file default-exports. */
  screenOf(id: string): string | undefined {
    return this.out(id, 'uses')[0]?.to;
  }

  relPath(file: string | undefined): string {
    if (!file) return '';
    const root = this.graph.root.replace(/[\\/]+$/, '');
    if (file.startsWith(root + '/') || file.startsWith(root + '\\')) return file.slice(root.length + 1);
    return file;
  }

  /** Graph ids of nodes whose source lives in `file`. */
  nodesInFile(file: string): string[] {
    const out: string[] = [];
    for (const n of this.nodes.values()) if (n.file === file) out.push(n.id);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export interface Described {
  kind: ViewKind;
  label: string;
  sub?: string;
}

function propsSummary(n: GraphNode, skip: string[] = [], max = 2): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(n.meta ?? {})) {
    if (!k.startsWith('prop:')) continue;
    const name = k.slice(5);
    if (skip.includes(name) || name === 'children' || name === 'key' || name === 'style') continue;
    parts.push(`${name}=${String(v).length > 24 ? `${String(v).slice(0, 23)}…` : v}`);
    if (parts.length >= max) break;
  }
  return parts.join(' ');
}

/** Two-line label for a graph node. */
export function describe(gi: GraphIndex, n: GraphNode): Described {
  const meta = n.meta ?? {};
  switch (n.kind) {
    case 'layout': {
      const folder = gi.nodes.get(gi.in(n.id, 'routeChild')[0]?.from ?? '');
      const screen = gi.nodes.get(gi.screenOf(n.id) ?? '');
      const nav = meta.navigator ? String(meta.navigator) : 'no navigator';
      return { kind: 'layout', label: `${folder?.label ?? ''}${basename(n.file ?? '_layout')}`, sub: `${screen ? `${screen.label} · ` : ''}${nav}` };
    }
    case 'route': {
      if (!n.file) return { kind: 'folder', label: n.label, sub: String(meta.url ?? '') };
      const screen = gi.nodes.get(gi.screenOf(n.id) ?? '');
      return { kind: 'route', label: basename(n.file), sub: `${screen ? `${screen.label} · ` : ''}${meta.url ?? ''}` };
    }
    case 'navigator': {
      const layoutFile = n.id.slice('nav:'.length);
      const where = n.file && n.file !== layoutFile ? `in ${basename(n.file)}` : propsSummary(n, [], 1);
      return { kind: 'navigator', label: `<${n.label}>`, sub: where || String(meta.navigator ?? '') };
    }
    case 'element': {
      const name = meta['prop:name'];
      const sub = name !== undefined ? `name=${name}` : meta.text !== undefined ? `“${meta.text}”` : propsSummary(n);
      return { kind: 'element', label: `<${n.label}>`, sub: sub || undefined };
    }
    case 'external':
      return { kind: 'external', label: n.label, sub: String(meta.package ?? '') };
    default:
      return { kind: n.kind, label: n.label, sub: basename(n.file ?? '') };
  }
}

// ---------------------------------------------------------------------------
// App structure tree
// ---------------------------------------------------------------------------

export interface TreeNode extends Described {
  /** Stable path id (survives refreshes, so expansion state is kept). */
  id: string;
  /** Graph node id ('' for synthetic nodes). */
  ref: string;
  parent?: string;
  /** Edge from the parent. */
  edge: ViewEdgeKind;
  depth: number;
}

const MAX_TREE_DEPTH = 40;
const HIDDEN_ROUTE_KINDS = new Set(['html', 'api', 'special', 'layout']);

/**
 * Lazily built App structure tree. `children()` is memoized; only the parts
 * the user expands are ever computed, so large apps stay cheap.
 */
export class StructureTree {
  private readonly byId = new Map<string, TreeNode>();
  private readonly kids = new Map<string, TreeNode[]>();
  private rootNodes: TreeNode[] | undefined;

  constructor(
    readonly gi: GraphIndex,
    readonly opts: MapOptions,
  ) {}

  get(id: string): TreeNode | undefined {
    return this.byId.get(id);
  }

  roots(): TreeNode[] {
    if (!this.rootNodes) {
      const g = this.gi.graph;
      const rootId = g.appDir ? `route:${g.appDir}` : undefined;
      const root = rootId ? this.gi.nodes.get(rootId) : undefined;
      this.rootNodes = root ? [this.make(undefined, this.layoutOf(root.id) ?? root.id, 'child')] : [];
    }
    return this.rootNodes;
  }

  children(node: TreeNode): TreeNode[] {
    let list = this.kids.get(node.id);
    if (!list) {
      list = node.depth >= MAX_TREE_DEPTH ? [] : this.compute(node);
      this.kids.set(node.id, list);
    }
    return list;
  }

  /** Ancestor ids from the root down to (not including) `id`. */
  ancestors(id: string): string[] {
    const out: string[] = [];
    let cur = this.byId.get(id)?.parent;
    while (cur) {
      out.unshift(cur);
      cur = this.byId.get(cur)?.parent;
    }
    return out;
  }

  /** Breadth-first search through the (lazily built) tree. */
  find(pred: (n: TreeNode) => boolean, cap = 3000): TreeNode[] {
    const out: TreeNode[] = [];
    const queue = [...this.roots()];
    let seen = 0;
    while (queue.length && seen < cap) {
      const n = queue.shift()!;
      seen++;
      if (pred(n)) out.push(n);
      queue.push(...this.children(n));
    }
    return out;
  }

  private make(parent: TreeNode | undefined, ref: string, edge: ViewEdgeKind, override?: Partial<Described>): TreeNode {
    const n = this.gi.nodes.get(ref)!;
    const id = parent ? `${parent.id}>${ref}` : ref;
    const node: TreeNode = { ...describe(this.gi, n), ...override, id, ref, edge, depth: parent ? parent.depth + 1 : 0 };
    if (parent) node.parent = parent.id;
    this.byId.set(id, node);
    return node;
  }

  /** The `_layout` file of a route folder, if it has one. */
  private layoutOf(folderId: string): string | undefined {
    return this.gi.out(folderId, 'routeChild').find((e) => this.gi.nodes.get(e.to)?.kind === 'layout')?.to;
  }

  private folderOf(layoutId: string): string | undefined {
    return this.gi.in(layoutId, 'routeChild')[0]?.from;
  }

  /** Map a route target to what we draw for it: a folder's layout stands for the folder. */
  private routeTarget(id: string): string {
    const n = this.gi.nodes.get(id);
    if (n?.kind === 'route' && !n.file) return this.layoutOf(id) ?? id;
    return id;
  }

  private compute(node: TreeNode): TreeNode[] {
    const n = this.gi.nodes.get(node.ref);
    if (!n) return [];
    switch (node.kind) {
      case 'folder':
        return this.folderChildren(node, n.id, new Set());
      case 'layout':
        return this.layoutChildren(node, n);
      case 'navigator':
        return this.navigatorChildren(node, n);
      case 'element': {
        const out = this.gi.out(n.id, 'config').map((e) => this.make(node, e.to, 'config'));
        for (const e of this.gi.out(n.id, 'opens')) out.push(this.make(node, this.routeTarget(e.to), 'opens'));
        // A workspace component used inside the navigator (e.g. <MiniPlayer/> in a BottomAccessory): show what it renders.
        const origin = this.gi.nodes.get(String(n.meta?.originKey ?? ''));
        if (!out.length && origin && (origin.kind === 'component' || origin.kind === 'screen')) return this.renderChildren(node, origin.id);
        return out;
      }
      case 'route': {
        const screen = this.gi.screenOf(n.id);
        return screen ? this.renderChildren(node, screen) : [];
      }
      case 'component':
      case 'screen':
        return this.renderChildren(node, n.id);
      default:
        return [];
    }
  }

  /** The app/ folder itself (its routes are the "root level" of the App structure). */
  private appRootId(): string | undefined {
    return this.gi.graph.appDir ? `route:${this.gi.graph.appDir}` : undefined;
  }

  /** Routes in a folder that `declared` does not already cover (subfolders without a layout are flattened). */
  private folderChildren(
    parent: TreeNode,
    folderId: string,
    declared: Set<string>,
    edge: ViewEdgeKind = 'child',
    prefix = '',
    rootLevel = folderId === this.appRootId(),
  ): TreeNode[] {
    const out: TreeNode[] = [];
    // With hideRootStubs, a root-level route with nothing under it is left out.
    const keep = (n: TreeNode): boolean => !(rootLevel && this.opts.hideRootStubs && this.children(n).length === 0);
    for (const e of this.gi.out(folderId, 'routeChild')) {
      const c = this.gi.nodes.get(e.to);
      if (!c || HIDDEN_ROUTE_KINDS.has(String(c.meta?.routeKind))) continue;
      if (!c.file) {
        const layout = this.layoutOf(c.id);
        if (layout) {
          if (!declared.has(layout)) {
            const n = this.make(parent, layout, edge);
            if (keep(n)) out.push(n);
          }
        } else {
          out.push(...this.folderChildren(parent, c.id, declared, edge, `${prefix}${c.label}`, rootLevel));
        }
      } else if (!declared.has(c.id)) {
        const n = this.make(parent, c.id, edge, prefix ? { label: `${prefix}${describe(this.gi, c).label}` } : undefined);
        if (keep(n)) out.push(n);
      }
    }
    return out;
  }

  private layoutChildren(node: TreeNode, layout: GraphNode): TreeNode[] {
    const out: TreeNode[] = [];
    const nav = this.gi.out(layout.id, 'config')[0]?.to;
    const navNode = nav ? this.gi.nodes.get(nav) : undefined;
    // Components that only exist to configure the navigator are already drawn as its children.
    const skip = new Set<string>();
    if (navNode) {
      out.push(this.make(node, navNode.id, 'config'));
      if (typeof navNode.meta?.originKey === 'string') skip.add(navNode.meta.originKey);
      if (typeof navNode.meta?.hostComponent === 'string') skip.add(navNode.meta.hostComponent);
      const walk = (id: string): void => {
        for (const e of this.gi.out(id, 'config')) {
          const k = this.gi.nodes.get(e.to)?.meta?.originKey;
          if (typeof k === 'string') skip.add(k);
          walk(e.to);
        }
      };
      walk(navNode.id);
    }
    const screen = this.gi.screenOf(layout.id);
    if (screen) {
      for (const c of this.renderChildren(node, screen, skip)) out.push(c);
    }
    if (!navNode) {
      const folder = this.folderOf(layout.id);
      if (folder) out.push(...this.folderChildren(node, folder, new Set(), 'child'));
    }
    return out;
  }

  private navigatorChildren(node: TreeNode, nav: GraphNode): TreeNode[] {
    const out = this.gi.out(nav.id, 'config').map((e) => this.make(node, e.to, 'config'));
    // Routes the navigator shows without a Screen/Trigger for them.
    const layoutId = `route:${nav.id.slice('nav:'.length)}`;
    const declared = new Set<string>();
    const walk = (id: string): void => {
      for (const e of this.gi.out(id, 'config')) {
        for (const o of this.gi.out(e.to, 'opens')) declared.add(this.routeTarget(o.to));
        walk(e.to);
      }
    };
    walk(nav.id);
    const folder = this.folderOf(layoutId);
    if (folder) out.push(...this.folderChildren(node, folder, declared, 'implicit'));
    return out;
  }

  private renderChildren(node: TreeNode, componentId: string, skip?: Set<string>): TreeNode[] {
    // Cycle guard: don't expand a component inside itself.
    const chain = new Set(this.ancestors(node.id).map((id) => this.byId.get(id)?.ref));
    chain.add(node.ref);
    const out: TreeNode[] = [];
    for (const e of this.gi.out(componentId, 'renders')) {
      const c = this.gi.nodes.get(e.to);
      if (!c || skip?.has(c.id) || !passesFilter(c, this.opts)) continue;
      if (chain.has(c.id) && c.kind !== 'external') continue;
      const count = Number(e.meta?.count ?? 1);
      const d = describe(this.gi, c);
      // `ItemSeparatorComponent={Sep}`: passed as a prop rather than rendered as <Sep/>.
      const tag = e.meta?.reference ? `as ${String(e.meta.prop)}` : count > 1 ? `×${count}` : '';
      out.push(this.make(node, c.id, 'renders', tag ? { sub: `${d.sub ? `${d.sub} ` : ''}${tag}` } : undefined));
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Visible part of the tree
// ---------------------------------------------------------------------------

export interface VisibleNode extends TreeNode {
  /** Number of children (before the per-parent limit). */
  childCount: number;
  expanded: boolean;
}

export interface ViewEdge {
  id: string;
  from: string;
  to: string;
  kind: ViewEdgeKind;
}

export interface VisibleGraph {
  nodes: VisibleNode[];
  edges: ViewEdge[];
  /** True if the global node cap cut the picture short. */
  truncated: boolean;
}

export interface VisibleOptions {
  /** How many children of one parent to draw before a "N more…" node (per-parent overrides in `limits`). */
  perParent?: number;
  limits?: Map<string, number>;
  /** Hard cap on drawn nodes. */
  cap?: number;
}

export const MORE_PREFIX = 'more:';

/** Expanded part of the structure tree, with "N more…" placeholders. */
export function visibleTree(tree: StructureTree, expanded: Set<string>, o: VisibleOptions = {}): VisibleGraph {
  const perParent = o.perParent ?? 25;
  const cap = o.cap ?? 400;
  const nodes: VisibleNode[] = [];
  const edges: ViewEdge[] = [];
  let truncated = false;
  const queue: TreeNode[] = [...tree.roots()];
  while (queue.length) {
    const n = queue.shift()!;
    if (nodes.length >= cap) {
      truncated = true;
      break;
    }
    const kids = tree.children(n);
    const isOpen = expanded.has(n.id) && kids.length > 0;
    nodes.push({ ...n, childCount: kids.length, expanded: isOpen });
    if (n.parent) edges.push({ id: `${n.parent}=>${n.id}`, from: n.parent, to: n.id, kind: n.edge });
    if (!isOpen) continue;
    const limit = o.limits?.get(n.id) ?? perParent;
    queue.push(...kids.slice(0, limit));
    if (kids.length > limit) {
      const id = `${MORE_PREFIX}${n.id}`;
      const rest = kids.length - limit;
      nodes.push({ id, ref: '', kind: 'more', label: `+ ${rest} more…`, sub: 'click to show', parent: n.id, edge: 'more', depth: n.depth + 1, childCount: 0, expanded: false });
      edges.push({ id: `${n.id}=>${id}`, from: n.id, to: id, kind: 'more' });
    }
  }
  return { nodes, edges, truncated };
}

const ALWAYS_OPEN: ReadonlySet<ViewKind> = new Set(['folder', 'layout', 'navigator', 'element']);

/**
 * Initial expansion: the whole navigation skeleton (layouts, navigators,
 * Triggers/Screens) plus route screens while the picture stays small.
 */
export function defaultExpanded(tree: StructureTree, budget = 45, skeletonCap = 300): Set<string> {
  const expanded = new Set<string>();
  let visible = tree.roots().length;
  const queue = [...tree.roots()];
  const deferred: TreeNode[] = [];
  while (queue.length) {
    const n = queue.shift()!;
    if (!ALWAYS_OPEN.has(n.kind)) {
      if (n.kind === 'route') deferred.push(n);
      continue;
    }
    const kids = tree.children(n);
    if (!kids.length || visible + kids.length > skeletonCap) continue;
    expanded.add(n.id);
    visible += kids.length;
    queue.push(...kids);
  }
  for (const n of deferred) {
    const kids = tree.children(n);
    if (!kids.length || visible + kids.length > budget) continue;
    expanded.add(n.id);
    visible += kids.length;
  }
  return expanded;
}

// ---------------------------------------------------------------------------
// Focus graph
// ---------------------------------------------------------------------------

export interface FocusNode extends Described {
  id: string;
  ref: string;
  role: 'focus' | 'up' | 'down';
}

export interface FocusGraph {
  nodes: FocusNode[];
  edges: ViewEdge[];
  /** Neighbours left out because of the cap. */
  omitted: number;
}

export interface FocusLimits {
  up?: number;
  down?: number;
  cap?: number;
}

/**
 * Neighbourhood of one node: who renders/uses it (upwards until the route or
 * layout that hosts it) and what it renders (`down` levels).
 *
 * A route/layout and the component it default-exports are drawn as one node
 * (the route), the same way the App structure tree does.
 */
export function focusGraph(gi: GraphIndex, focusId: string, opts: MapOptions, limits: FocusLimits = {}): FocusGraph {
  if (!gi.nodes.has(focusId)) return { nodes: [], edges: [], omitted: 0 };
  const upDepth = limits.up ?? 6;
  const downDepth = limits.down ?? 2;
  const cap = limits.cap ?? 80;
  const nodes = new Map<string, FocusNode>();
  const edges = new Map<string, ViewEdge>();
  let omitted = 0;

  /** Screen component -> the route/layout file that default-exports it. */
  const canonical = (id: string): string => {
    const n = gi.nodes.get(id);
    if (n?.kind === 'screen') return gi.in(id, 'uses')[0]?.from ?? id;
    return id;
  };
  /** Graph ids a drawn node stands for (route + its screen). */
  const members = (id: string): string[] => {
    const screen = gi.nodes.get(id)?.kind === 'route' || gi.nodes.get(id)?.kind === 'layout' ? gi.screenOf(id) : undefined;
    return screen ? [id, screen] : [id];
  };

  const focus = canonical(focusId);
  const add = (id: string, role: FocusNode['role']): boolean => {
    if (nodes.has(id)) return true;
    if (nodes.size >= cap) {
      omitted++;
      return false;
    }
    const n = gi.nodes.get(id)!;
    nodes.set(id, { ...describe(gi, n), id, ref: id, role });
    return true;
  };
  const link = (from: string, to: string, kind: ViewEdgeKind): void => {
    if (from === to) return;
    const id = `${from}=>${to}`;
    if (!edges.has(id)) edges.set(id, { id, from, to, kind });
  };

  add(focus, 'focus');

  // Upstream.
  const isHost = (id: string): boolean => {
    const k = gi.nodes.get(id)?.kind;
    return k === 'route' || k === 'layout';
  };
  let frontier = [focus];
  for (let d = 0; d < upDepth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      if (id !== focus && isHost(id)) continue;
      const parents: { from: string; kind: ViewEdgeKind }[] = [];
      for (const m of members(id)) {
        const instances = gi.instancesOf(m);
        // Navigator items already show where in a file it is used; skip the file-level "renders" edge then.
        const instanceFiles = new Set(instances.map((el) => gi.nodes.get(el)?.file));
        for (const e of gi.in(m)) {
          if (e.kind === 'renders' && instanceFiles.has(gi.nodes.get(e.from)?.file)) continue;
          if (e.kind === 'renders' || e.kind === 'config' || e.kind === 'opens') parents.push({ from: canonical(e.from), kind: e.kind });
        }
        for (const el of instances) parents.push({ from: el, kind: 'instance' });
      }
      for (const p of parents) {
        if (p.from === id) continue;
        const known = nodes.has(p.from);
        if (!add(p.from, 'up')) continue;
        link(p.from, id, p.kind);
        if (!known) next.push(p.from);
      }
    }
    frontier = next;
  }

  // Downstream.
  const down = (id: string, depth: number): void => {
    if (depth >= downDepth) return;
    for (const m of members(id)) {
      for (const e of gi.out(m)) {
        if (e.kind !== 'renders' && e.kind !== 'config' && e.kind !== 'opens') continue;
        const c = gi.nodes.get(e.to);
        if (!c || !passesFilter(c, opts)) continue;
        const to = canonical(c.id);
        if (to === id) continue;
        const known = nodes.has(to);
        if (!add(to, 'down')) continue;
        link(id, to, e.kind);
        if (!known) down(to, depth + 1);
      }
    }
  };
  down(focus, 0);

  return { nodes: [...nodes.values()], edges: [...edges.values()], omitted };
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export interface SearchHit {
  id: string;
  label: string;
  detail: string;
  kind: GraphNodeKind;
}

const SEARCHABLE: ReadonlySet<GraphNodeKind> = new Set(['component', 'screen', 'external', 'route', 'layout']);

/** Autocomplete over every component (workspace and package), screen and route. */
export function searchNodes(gi: GraphIndex, query: string, limit = 12): SearchHit[] {
  const q = query.trim().toLowerCase();
  const scored: { hit: SearchHit; score: number }[] = [];
  for (const n of gi.nodes.values()) {
    if (!SEARCHABLE.has(n.kind) || (n.kind === 'route' && !n.file)) continue;
    const d = describe(gi, n);
    const label = n.kind === 'route' || n.kind === 'layout' ? gi.relPath(n.file) : n.label;
    const detail = n.kind === 'external' ? String(n.meta?.package ?? '') : n.kind === 'route' || n.kind === 'layout' ? d.sub ?? '' : gi.relPath(n.file);
    const l = label.toLowerCase();
    let score: number;
    if (!q) score = n.kind === 'external' ? 5 : 4;
    else if (l === q) score = 0;
    else if (l.startsWith(q)) score = 1;
    else if (l.split(/[./\\]/).some((s) => s.startsWith(q))) score = 2;
    else if (l.includes(q)) score = 3;
    else if (detail.toLowerCase().includes(q)) score = 4;
    else continue;
    scored.push({ hit: { id: n.id, label, detail, kind: n.kind }, score });
  }
  scored.sort((a, b) => a.score - b.score || a.hit.label.length - b.hit.label.length || a.hit.label.localeCompare(b.hit.label));
  return scored.slice(0, limit).map((s) => s.hit);
}

/** Facts for the details sidebar. */
export function nodeDetails(gi: GraphIndex, id: string): { kind: GraphNodeKind; label: string; file: string; line?: number; usedIn: number; renders: number; meta: [string, string][] } | undefined {
  const n = gi.nodes.get(id);
  if (!n) return undefined;
  const meta: [string, string][] = [];
  for (const [k, v] of Object.entries(n.meta ?? {})) {
    if (k === 'relativePath' || k === 'originKey' || k === 'hostComponent') continue;
    meta.push([k.startsWith('prop:') ? k.slice(5) : k, String(v)]);
  }
  return {
    kind: n.kind,
    label: n.label,
    file: gi.relPath(n.file),
    ...(n.line !== undefined ? { line: n.line } : {}),
    usedIn: gi.usedInCount(n.id),
    renders: gi.rendersCount(n.id),
    meta,
  };
}
