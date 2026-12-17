/**
 * The Map webview: draws the project graph with cytoscape + dagre.
 *
 * Bundled by esbuild into dist/webview.js (browser IIFE). Talks to the
 * extension through postMessage only:
 *
 *   extension -> webview: { type: 'graph', graph } | { type: 'focus', id } | { type: 'activeFile', file } | { type: 'status', text }
 *   webview -> extension: { type: 'ready' } | { type: 'open', file, line, col } | { type: 'rendered', mode, nodeCount, edgeCount }
 */
import cytoscape from 'cytoscape';
import dagre from 'cytoscape-dagre';
import type { ProjectGraph } from '../analyzer/graphTypes';
import {
  DEFAULT_OPTIONS,
  defaultExpanded,
  focusGraph,
  GraphIndex,
  MORE_PREFIX,
  nodeDetails,
  searchNodes,
  StructureTree,
  visibleTree,
  type MapOptions,
  type ViewEdge,
  type ViewKind,
} from '../map/derive';

cytoscape.use(dagre);

interface VsCodeApi {
  postMessage(msg: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;
const vscode = acquireVsCodeApi();

type Mode = 'structure' | 'focus';
type Dir = 'TB' | 'LR';

interface Persisted {
  mode: Mode;
  focusId?: string;
  opts: MapOptions;
  follow: boolean;
  dir: Dir;
  expanded?: string[];
  collapsedByUser?: string[];
}

interface DrawNode {
  id: string;
  ref: string;
  kind: ViewKind;
  label: string;
  sub?: string;
  childCount?: number;
  expanded?: boolean;
  role?: 'focus' | 'up' | 'down';
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

const saved = (vscode.getState() ?? {}) as Partial<Persisted>;
const state = {
  mode: (saved.mode ?? 'structure') as Mode,
  focusId: saved.focusId,
  opts: { ...DEFAULT_OPTIONS, ...(saved.opts ?? {}) } as MapOptions,
  follow: saved.follow ?? true,
  dir: (saved.dir ?? 'TB') as Dir,
  expanded: saved.expanded ? new Set(saved.expanded) : undefined,
  limits: new Map<string, number>(),
  selected: undefined as string | undefined,
  activeFile: undefined as string | undefined,
  graph: undefined as ProjectGraph | undefined,
  gi: undefined as GraphIndex | undefined,
  tree: undefined as StructureTree | undefined,
  drawn: new Map<string, DrawNode>(),
};

function persist(): void {
  const s: Persisted = { mode: state.mode, opts: state.opts, follow: state.follow, dir: state.dir };
  if (state.focusId) s.focusId = state.focusId;
  if (state.expanded) s.expanded = [...state.expanded];
  vscode.setState(s);
}

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

document.body.innerHTML = `
<div id="toolbar" role="toolbar">
  <div class="seg" role="group" aria-label="Mode">
    <button id="modeStructure" data-mode="structure" title="Layouts, navigators, tabs and the screens they open">App structure</button>
    <button id="modeFocus" data-mode="focus" title="One component: who renders it and what it renders">Focus component</button>
  </div>
  <div class="search">
    <input id="search" type="search" placeholder="Focus a component… ( / )" autocomplete="off" spellcheck="false" aria-label="Find a component to focus" />
    <ul id="results" role="listbox" hidden></ul>
  </div>
  <label title="Show components from packages such as expo-router or expo-image"><input type="checkbox" id="optExternal" /> Package components</label>
  <label title="Hide View, Text, Pressable, ScrollView and other react-native building blocks"><input type="checkbox" id="optPrimitives" /> Hide RN primitives</label>
  <label title="App structure: hide routes directly under app/ that have nothing under them"><input type="checkbox" id="optStubs" /> Hide root stubs</label>
  <label title="Highlight the file in the active editor"><input type="checkbox" id="optFollow" /> Follow editor</label>
  <span class="spacer"></span>
  <button id="dir" title="Switch between top-down and left-to-right layout">↓</button>
  <button id="collapseAll" title="Back to the starting expansion">Reset</button>
  <button id="fit" title="Fit to screen (F)">Fit</button>
  <button id="openInspector" title="Screen Inspector: see the running web app and which components draw each part">Screen Inspector</button>
</div>
<div id="main">
  <div id="cy" aria-label="Component map"></div>
  <div id="empty" hidden></div>
  <aside id="details" hidden></aside>
</div>
<div id="legend"></div>
<div id="status"></div>
<div id="tip" hidden></div>
`;

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const searchInput = $<HTMLInputElement>('search');
const results = $<HTMLUListElement>('results');
const details = $<HTMLElement>('details');
const statusEl = $<HTMLElement>('status');
const tip = $<HTMLElement>('tip');
const emptyEl = $<HTMLElement>('empty');

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------

const cssVar = (name: string, fallback: string): string => {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
};

interface Theme {
  fg: string;
  muted: string;
  bg: string;
  focus: string;
  highlight: string;
  font: string;
  kind: Record<ViewKind, string>;
}

function readTheme(): Theme {
  const fg = cssVar('--vscode-editor-foreground', '#cccccc');
  const muted = cssVar('--vscode-descriptionForeground', '#9d9d9d');
  return {
    fg,
    muted,
    bg: cssVar('--vscode-editor-background', '#1e1e1e'),
    focus: cssVar('--vscode-focusBorder', '#007fd4'),
    highlight: cssVar('--vscode-editor-findMatchHighlightBackground', 'rgba(234, 92, 0, 0.33)'),
    font: cssVar('--vscode-font-family', '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'),
    kind: {
      layout: cssVar('--vscode-charts-purple', '#b180d7'),
      navigator: cssVar('--vscode-charts-orange', '#d18616'),
      element: cssVar('--vscode-charts-yellow', '#cca700'),
      route: cssVar('--vscode-charts-blue', '#3794ff'),
      screen: cssVar('--vscode-charts-blue', '#3794ff'),
      component: cssVar('--vscode-charts-green', '#89d185'),
      external: muted,
      folder: muted,
      more: muted,
    },
  };
}

let theme = readTheme();

const SHAPES: Record<ViewKind, cytoscape.Css.NodeShape> = {
  layout: 'round-rectangle',
  navigator: 'cut-rectangle',
  element: 'round-tag',
  route: 'rectangle',
  screen: 'rectangle',
  component: 'round-rectangle',
  external: 'barrel',
  folder: 'rhomboid',
  more: 'round-rectangle',
};

const KIND_NAMES: [ViewKind, string][] = [
  ['layout', 'Layout (_layout)'],
  ['navigator', 'Navigator (Stack / NativeTabs)'],
  ['element', 'Navigator item (Trigger, Screen, Icon…)'],
  ['route', 'Route screen'],
  ['component', 'Your component'],
  ['external', 'Package component'],
];

function cyStyle(): cytoscape.StylesheetJson {
  const t = theme;
  return [
    {
      selector: 'node',
      style: {
        shape: (ele: cytoscape.NodeSingular) => SHAPES[ele.data('kind') as ViewKind] ?? 'round-rectangle',
        width: 'data(w)',
        height: 'data(h)',
        label: 'data(display)',
        'text-wrap': 'wrap',
        'text-valign': 'center',
        'text-halign': 'center',
        'font-family': t.font,
        'font-size': 12,
        'line-height': 1.3,
        color: t.fg,
        'background-color': (ele: cytoscape.NodeSingular) => t.kind[ele.data('kind') as ViewKind] ?? t.muted,
        'background-opacity': 0.16,
        'border-width': 1.5,
        'border-color': (ele: cytoscape.NodeSingular) => t.kind[ele.data('kind') as ViewKind] ?? t.muted,
      },
    },
    { selector: 'node[kind="layout"]', style: { 'border-width': 2.5, 'font-weight': 'bold' } },
    { selector: 'node[kind="navigator"]', style: { 'border-width': 2.5, 'font-weight': 'bold' } },
    { selector: 'node[kind="more"], node[kind="folder"]', style: { 'border-style': 'dashed', 'background-opacity': 0.04, color: t.muted } },
    { selector: 'node.collapsed', style: { 'border-style': 'double', 'border-width': 3.5 } },
    { selector: 'node[role="focus"]', style: { 'border-width': 3.5, 'font-weight': 'bold', 'background-opacity': 0.3 } },
    {
      selector: 'node.match',
      style: { 'underlay-color': t.highlight, 'underlay-opacity': 0.6, 'underlay-padding': 5, 'underlay-shape': 'round-rectangle' },
    },
    {
      selector: 'node.same',
      style: { 'underlay-color': t.focus, 'underlay-opacity': 0.25, 'underlay-padding': 5, 'underlay-shape': 'round-rectangle' },
    },
    { selector: 'node:selected', style: { 'border-color': t.focus, 'border-width': 3.5, 'overlay-color': t.focus, 'overlay-opacity': 0.08, 'overlay-padding': 3 } },
    {
      selector: 'node.toggle',
      style: {
        shape: 'ellipse',
        width: 'data(w)',
        height: 16,
        label: 'data(display)',
        'font-size': 10,
        'font-weight': 'bold',
        color: t.bg,
        'background-color': t.muted,
        'background-opacity': 1,
        'border-width': 0,
        'text-valign': 'center',
        'text-halign': 'center',
      },
    },
    { selector: 'node.toggle:active', style: { 'overlay-opacity': 0 } },
    {
      selector: 'edge',
      style: {
        width: 1.3,
        'line-color': t.muted,
        'target-arrow-color': t.muted,
        'target-arrow-shape': 'triangle',
        'arrow-scale': 0.8,
        'curve-style': 'taxi',
        'taxi-direction': state.dir === 'TB' ? 'downward' : 'rightward',
        'taxi-turn': '50%',
        opacity: 0.75,
      },
    },
    { selector: 'edge[kind="opens"]', style: { 'line-style': 'dashed', 'line-color': t.kind.route, 'target-arrow-color': t.kind.route, width: 1.8 } },
    { selector: 'edge[kind="implicit"], edge[kind="instance"], edge[kind="more"]', style: { 'line-style': 'dotted' } },
    { selector: 'edge[kind="config"]', style: { 'line-color': t.kind.navigator, 'target-arrow-color': t.kind.navigator } },
    { selector: '.faded', style: { opacity: 0.25 } },
  ];
}

// ---------------------------------------------------------------------------
// Cytoscape
// ---------------------------------------------------------------------------

const cy = cytoscape({
  container: $('cy'),
  style: cyStyle(),
  // Zoom comes from the wheel handler below, so trackpads can pan with two fingers.
  userZoomingEnabled: false,
  minZoom: 0.08,
  maxZoom: 3,
  boxSelectionEnabled: false,
});

// Trackpad / wheel: two-finger scroll pans, pinch (which arrives as ctrl+wheel) zooms around the pointer.
// Shift+wheel pans sideways for a mouse wheel. Dragging the background still pans as before.
const cyEl = $('cy');
cyEl.addEventListener(
  'wheel',
  (e: WheelEvent) => {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cy.height() : 1;
    if (e.ctrlKey || e.metaKey) {
      const rect = cyEl.getBoundingClientRect();
      const factor = Math.pow(10, (-(e.deltaY * unit) / 100) * 0.25);
      const level = Math.min(cy.maxZoom(), Math.max(cy.minZoom(), cy.zoom() * factor));
      cy.zoom({ level, renderedPosition: { x: e.clientX - rect.left, y: e.clientY - rect.top } });
      return;
    }
    let dx = e.deltaX * unit;
    let dy = e.deltaY * unit;
    if (e.shiftKey && dx === 0) {
      dx = dy;
      dy = 0;
    }
    cy.panBy({ x: -dx, y: -dy });
  },
  { passive: false },
);

const measureCtx = document.createElement('canvas').getContext('2d')!;
function truncate(s: string, max = 42): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}
function sizeOf(lines: string[]): { w: number; h: number } {
  measureCtx.font = `12px ${theme.font}`;
  const w = Math.max(...lines.map((l) => measureCtx.measureText(l).width));
  return { w: Math.ceil(w) + 22, h: lines.length * 16 + 12 };
}

function drawData(n: DrawNode, order: number): cytoscape.ElementDefinition {
  const lines = [truncate(n.label)];
  if (n.sub) lines.push(truncate(n.sub, 36));
  const { w, h } = sizeOf(lines);
  const data: Record<string, unknown> = { id: n.id, ref: n.ref, kind: n.kind, display: lines.join('\n'), w, h, order };
  if (n.role) data.role = n.role;
  const classes: string[] = [];
  if (n.childCount && !n.expanded && state.mode === 'structure') classes.push('collapsed');
  return { group: 'nodes', data, classes: classes.join(' ') };
}

function edgeData(e: ViewEdge, order: number): cytoscape.ElementDefinition {
  return { group: 'edges', data: { id: e.id, source: e.from, target: e.to, kind: e.kind, order } };
}

const TOGGLE = 'toggle:';

/** Small +N / − handles under nodes that have children (structure mode). */
function placeToggles(): void {
  cy.nodes('.toggle').remove();
  if (state.mode !== 'structure') return;
  const add: cytoscape.ElementDefinition[] = [];
  cy.nodes().forEach((n) => {
    const d = state.drawn.get(n.id());
    if (!d?.childCount) return;
    const label = d.expanded ? '−' : `+${d.childCount}`;
    const pos = n.position();
    const w = Math.max(16, label.length * 7 + 8);
    const p = state.dir === 'TB' ? { x: pos.x, y: pos.y + n.data('h') / 2 } : { x: pos.x + n.data('w') / 2, y: pos.y };
    add.push({ group: 'nodes', data: { id: TOGGLE + n.id(), owner: n.id(), display: label, w }, classes: 'toggle', position: p, grabbable: false, selectable: false });
  });
  cy.add(add);
}

cy.on('position', 'node', (ev) => {
  const n = ev.target as cytoscape.NodeSingular;
  if (n.hasClass('toggle')) return;
  const t = cy.getElementById(TOGGLE + n.id());
  if (t.nonempty()) {
    const pos = n.position();
    t.position(state.dir === 'TB' ? { x: pos.x, y: pos.y + n.data('h') / 2 } : { x: pos.x + n.data('w') / 2, y: pos.y });
  }
});

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

type ViewportIntent = { kind: 'fit' } | { kind: 'keep' } | { kind: 'anchor'; id: string; rendered: cytoscape.Position };

function setEmpty(text: string | undefined): void {
  emptyEl.hidden = !text;
  emptyEl.textContent = text ?? '';
}

function render(intent: ViewportIntent = { kind: 'keep' }): void {
  const gi = state.gi;
  updateToolbar();
  if (!gi) {
    cy.elements().remove();
    return;
  }
  let nodes: DrawNode[] = [];
  let edges: ViewEdge[] = [];
  let note = '';

  if (state.mode === 'structure') {
    const tree = (state.tree ??= new StructureTree(gi, state.opts));
    if (!state.expanded) state.expanded = defaultExpanded(tree);
    const v = visibleTree(tree, state.expanded, { limits: state.limits });
    nodes = v.nodes;
    edges = v.edges;
    if (!nodes.length) setEmpty('No Expo Router app folder (app/ or src/app/) was found in this workspace. Use “Focus component” to explore components.');
    else setEmpty(undefined);
    if (v.truncated) note = ' · limit reached: collapse something to see more';
  } else {
    if (!state.focusId || !gi.nodes.has(state.focusId)) {
      setEmpty('Type a component name in the search box (e.g. “NativeTabs.Trigger.Icon” or “Card”) to see where it is used and what it renders.');
      nodes = [];
    } else {
      setEmpty(undefined);
      const f = focusGraph(gi, state.focusId, state.opts);
      nodes = f.nodes;
      edges = f.edges;
      if (f.omitted) note = ` · ${f.omitted} more not shown`;
    }
  }

  state.drawn = new Map(nodes.map((n) => [n.id, n]));
  const zoom = cy.zoom();
  const pan = cy.pan();
  cy.batch(() => {
    cy.elements().remove();
    cy.add(nodes.map((n, i) => drawData(n, i)));
    cy.add(edges.filter((e) => state.drawn.has(e.from) && state.drawn.has(e.to)).map((e, i) => edgeData(e, i)));
  });

  const layout = cy.elements().layout({
    name: 'dagre',
    rankDir: state.dir,
    nodeSep: state.dir === 'TB' ? 14 : 8,
    rankSep: state.dir === 'TB' ? 48 : 60,
    edgeSep: 8,
    // Keep source order (tabs left to right as written in _layout). dagre
    // places nodes it receives later further left, hence the descending sort.
    sort: (a: cytoscape.SingularElementArgument, b: cytoscape.SingularElementArgument) => b.data('order') - a.data('order'),
    animate: false,
    fit: false,
  } as cytoscape.LayoutOptions);
  layout.run();
  placeToggles();

  if (intent.kind === 'fit' || nodes.length === 0) {
    fitView(true);
  } else if (intent.kind === 'anchor' && cy.getElementById(intent.id).nonempty()) {
    cy.zoom(zoom);
    const now = cy.getElementById(intent.id).renderedPosition();
    cy.pan({ x: cy.pan().x + intent.rendered.x - now.x, y: cy.pan().y + intent.rendered.y - now.y });
  } else {
    cy.zoom(zoom);
    cy.pan(pan);
  }

  if (state.selected && cy.getElementById(state.selected).nonempty()) {
    cy.getElementById(state.selected).select();
    showDetails(state.selected);
  } else {
    state.selected = undefined;
    details.hidden = true;
  }
  highlightSame();
  highlightActiveFile(false);

  const count = nodes.length;
  statusEl.textContent = `${count} node${count === 1 ? '' : 's'} · ${state.mode === 'structure' ? 'App structure' : 'Focus'}${note}`;
  persist();
  vscode.postMessage({ type: 'rendered', mode: state.mode, nodeCount: count, edgeCount: cy.edges().length });
}

/**
 * Fit everything if it stays readable. Otherwise (`readable`) zoom to a
 * legible size and start at the top of the tree; the Fit button always shows all.
 */
function fitView(readable = false): void {
  const els = cy.nodes(':not(.toggle)');
  if (els.empty()) return;
  cy.fit(els, 30);
  const MIN_READABLE = 0.7;
  if (cy.zoom() > 1.1 || (readable && cy.zoom() < MIN_READABLE)) {
    cy.zoom(cy.zoom() > 1.1 ? 1.1 : 0.85);
    const bb = els.boundingBox();
    const root = els.filter((n) => n.indegree(false) === 0).first() as unknown as cytoscape.NodeSingular;
    const cx = root.nonempty() ? root.position().x : (bb.x1 + bb.x2) / 2;
    if (state.dir === 'TB') cy.pan({ x: cy.width() / 2 - cx * cy.zoom(), y: 30 - bb.y1 * cy.zoom() });
    else cy.pan({ x: 30 - bb.x1 * cy.zoom(), y: cy.height() / 2 - (root.nonempty() ? root.position().y : (bb.y1 + bb.y2) / 2) * cy.zoom() });
  }
}

/** Mark other copies of the selected component (a shared component appears under every parent). */
function highlightSame(): void {
  cy.nodes('.same').removeClass('same');
  if (!state.selected) return;
  const ref = cy.getElementById(state.selected).data('ref');
  if (!ref) return;
  cy.nodes().forEach((n) => {
    if (n.id() !== state.selected && n.data('ref') === ref) n.addClass('same');
  });
}

function highlightActiveFile(center: boolean): void {
  cy.nodes('.match').removeClass('match');
  const gi = state.gi;
  if (!state.follow || !state.activeFile || !gi) return;
  const file = state.activeFile;
  const matches = cy.nodes().filter((n) => {
    const ref = n.data('ref') as string | undefined;
    const g = ref ? gi.nodes.get(ref) : undefined;
    if (!g) return false;
    if (g.file === file) return true;
    // A route node also stands for its screen component.
    const screen = g.kind === 'route' || g.kind === 'layout' ? gi.nodes.get(gi.screenOf(g.id) ?? '') : undefined;
    return screen?.file === file;
  });
  matches.addClass('match');
  if (center && matches.nonempty()) {
    const target = matches.length > 6 ? matches.slice(0, 6) : matches;
    cy.animate({ center: { eles: target }, duration: 350, easing: 'ease-in-out-cubic' });
  }
}

/** Expand the structure tree so that a node for `file` becomes visible. Returns true if something changed. */
function revealFile(file: string): boolean {
  const tree = state.tree;
  const gi = state.gi;
  if (!tree || !gi || !state.expanded) return false;
  const hit = tree.find((n) => {
    const g = gi.nodes.get(n.ref);
    if (!g) return false;
    if (g.file === file) return true;
    const screen = g.kind === 'route' || g.kind === 'layout' ? gi.nodes.get(gi.screenOf(g.id) ?? '') : undefined;
    return screen?.file === file;
  }, 4000)[0];
  if (!hit) return false;
  let changed = false;
  for (const a of tree.ancestors(hit.id)) {
    if (!state.expanded.has(a)) {
      state.expanded.add(a);
      changed = true;
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Details sidebar and tooltip
// ---------------------------------------------------------------------------

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const KIND_LABEL: Record<string, string> = {
  layout: 'Layout',
  navigator: 'Navigator',
  element: 'Navigator item',
  route: 'Route',
  screen: 'Screen component',
  component: 'Component',
  external: 'Package component',
  folder: 'Folder',
};

function showDetails(viewId: string): void {
  const gi = state.gi;
  const d = state.drawn.get(viewId);
  if (!gi || !d || !d.ref) {
    details.hidden = true;
    return;
  }
  const info = nodeDetails(gi, d.ref);
  if (!info) {
    details.hidden = true;
    return;
  }
  const g = gi.nodes.get(d.ref)!;
  const screenId = g.kind === 'route' || g.kind === 'layout' ? gi.screenOf(g.id) : undefined;
  const screen = screenId ? gi.nodes.get(screenId) : undefined;
  const originKey = typeof g.meta?.originKey === 'string' ? g.meta.originKey : undefined;
  const focusTarget = g.kind === 'element' && originKey && gi.nodes.has(originKey) ? originKey : d.ref;
  const focusLabel = gi.nodes.get(focusTarget)?.label ?? d.label;
  const where = info.file ? `${info.file}${info.line !== undefined ? `:${info.line + 1}` : ''}` : '';
  const rows = info.meta
    .filter(([k]) => k !== 'routeKind')
    .slice(0, 14)
    .map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`)
    .join('');
  const isRoute = g.kind === 'route' || g.kind === 'layout';
  const isNav = g.kind === 'navigator' || g.kind === 'element';
  const opens = gi.out(g.id, 'opens').map((e) => gi.nodes.get(e.to)).filter((x) => !!x);
  const stats = isNav
    ? `<span title="JSX children inside this element">Children <b>${gi.out(g.id, 'config').length}</b></span>${
        opens.length ? `<span>Opens <b>${esc(gi.relPath(opens[0]!.file) || opens[0]!.label)}</b></span>` : ''
      }`
    : `<span title="${isRoute ? 'Navigator items that open this route' : 'Distinct components / navigator items that render this'}">${isRoute ? 'Opened by' : 'Used in'} <b>${
        isRoute ? gi.in(g.id, 'opens').length : info.usedIn
      }</b></span><span title="Distinct components this renders">Renders <b>${info.renders}</b></span>`;
  details.innerHTML = `
    <div class="d-head"><span class="chip k-${esc(d.kind)}">${esc(KIND_LABEL[g.kind] ?? g.kind)}</span><button class="icon" id="dClose" title="Close">×</button></div>
    <h3>${esc(d.label)}</h3>
    ${d.sub ? `<div class="d-sub">${esc(d.sub)}</div>` : ''}
    ${where ? `<div class="d-file"><a href="#" id="dOpen">${esc(where)}</a></div>` : ''}
    ${screen && screen.file !== g.file ? `<div class="d-file">screen: ${esc(screen.label)}</div>` : ''}
    <div class="d-stats">${stats}</div>
    ${rows ? `<table>${rows}</table>` : ''}
    <div class="d-actions">
      ${g.file ? '<button id="dOpenBtn">Open file</button>' : ''}
      ${state.mode === 'structure' && d.childCount ? `<button id="dToggle" class="secondary">${d.expanded ? 'Collapse' : `Expand (${d.childCount})`}</button>` : ''}
      ${!(state.mode === 'focus' && state.focusId === focusTarget) ? `<button id="dFocus" class="secondary" title="Show where ${esc(focusLabel)} is used and what it renders">Focus ${esc(truncate(focusLabel, 28))}</button>` : ''}
    </div>
    <div class="d-hint">Double-click a node to open it · drag or two-finger scroll to pan · pinch or ctrl+scroll to zoom</div>`;
  details.hidden = false;
  const open = (): void => openRef(d.ref);
  $('dClose').onclick = () => {
    cy.$(':selected').unselect();
  };
  document.getElementById('dOpen')?.addEventListener('click', (e) => {
    e.preventDefault();
    open();
  });
  document.getElementById('dOpenBtn')?.addEventListener('click', open);
  document.getElementById('dToggle')?.addEventListener('click', () => toggle(viewId));
  document.getElementById('dFocus')?.addEventListener('click', () => setFocus(focusTarget));
}

function openRef(ref: string): void {
  const g = state.gi?.nodes.get(ref);
  if (!g?.file) return;
  vscode.postMessage({ type: 'open', file: g.file, line: g.line ?? 0, col: g.col ?? 0 });
}

cy.on('mouseover', 'node', (ev) => {
  const n = ev.target as cytoscape.NodeSingular;
  if (n.hasClass('toggle')) {
    tip.textContent = state.drawn.get(n.data('owner'))?.expanded ? 'Collapse' : 'Expand';
  } else {
    const d = state.drawn.get(n.id());
    const g = d?.ref ? state.gi?.nodes.get(d.ref) : undefined;
    if (!d) return;
    const where = g?.file ? `${state.gi!.relPath(g.file)}${g.line !== undefined ? `:${g.line + 1}` : ''}` : '';
    tip.innerHTML = `<b>${esc(d.label)}</b>${d.sub ? `<br>${esc(d.sub)}` : ''}${where ? `<br><span class="muted">${esc(where)}</span>` : ''}${
      d.kind === 'more' ? '<br><span class="muted">Click to show more</span>' : g?.file ? '<br><span class="muted">Double-click to open</span>' : ''
    }`;
  }
  tip.hidden = false;
});
cy.on('mousemove', (ev) => {
  const e = ev.originalEvent as MouseEvent | undefined;
  if (!e || tip.hidden) return;
  tip.style.left = `${e.clientX + 14}px`;
  tip.style.top = `${e.clientY + 14}px`;
});
cy.on('mouseout', 'node', () => {
  tip.hidden = true;
});

// ---------------------------------------------------------------------------
// Interaction
// ---------------------------------------------------------------------------

function toggle(viewId: string): void {
  const d = state.drawn.get(viewId);
  if (!d?.childCount || !state.expanded) return;
  const anchor = cy.getElementById(viewId).renderedPosition();
  if (state.expanded.has(viewId)) {
    state.expanded.delete(viewId);
    // Forget expansion below, so re-expanding starts compact.
    for (const id of [...state.expanded]) if (id.startsWith(`${viewId}>`)) state.expanded.delete(id);
  } else {
    state.expanded.add(viewId);
  }
  render({ kind: 'anchor', id: viewId, rendered: { ...anchor } });
}

cy.on('tap', 'node', (ev) => {
  const n = ev.target as cytoscape.NodeSingular;
  if (n.hasClass('toggle')) {
    toggle(n.data('owner'));
    return;
  }
  const id = n.id();
  if (id.startsWith(MORE_PREFIX)) {
    const parent = id.slice(MORE_PREFIX.length);
    state.limits.set(parent, (state.limits.get(parent) ?? 25) + 25);
    render({ kind: 'anchor', id, rendered: { ...n.renderedPosition() } });
  }
});

cy.on('dbltap', 'node', (ev) => {
  const n = ev.target as cytoscape.NodeSingular;
  if (n.hasClass('toggle')) return;
  const ref = n.data('ref') as string;
  if (ref) openRef(ref);
});

cy.on('select', 'node', (ev) => {
  const n = ev.target as cytoscape.NodeSingular;
  if (n.hasClass('toggle') || n.id().startsWith(MORE_PREFIX)) {
    n.unselect();
    return;
  }
  state.selected = n.id();
  showDetails(n.id());
  highlightSame();
});
cy.on('unselect', 'node', () => {
  if (cy.$('node:selected').empty()) {
    state.selected = undefined;
    details.hidden = true;
    highlightSame();
  }
});

function setMode(mode: Mode, intent: ViewportIntent = { kind: 'fit' }): void {
  state.mode = mode;
  state.selected = undefined;
  render(intent);
}

function setFocus(id: string): void {
  state.focusId = id;
  state.selected = id;
  setMode('focus');
}

function updateToolbar(): void {
  $('modeStructure').classList.toggle('active', state.mode === 'structure');
  $('modeFocus').classList.toggle('active', state.mode === 'focus');
  $<HTMLInputElement>('optExternal').checked = state.opts.showExternal;
  $<HTMLInputElement>('optPrimitives').checked = state.opts.hidePrimitives;
  $<HTMLInputElement>('optPrimitives').disabled = !state.opts.showExternal;
  $<HTMLInputElement>('optStubs').checked = state.opts.hideRootStubs;
  $<HTMLInputElement>('optFollow').checked = state.follow;
  $('dir').textContent = state.dir === 'TB' ? '↓' : '→';
  $('collapseAll').hidden = state.mode !== 'structure';
  if (state.mode === 'focus' && state.focusId && state.gi?.nodes.has(state.focusId) && document.activeElement !== searchInput) {
    searchInput.value = state.gi.nodes.get(state.focusId)!.label;
  }
}

$('modeStructure').onclick = () => setMode('structure');
$('modeFocus').onclick = () => {
  if (!state.focusId && state.selected) state.focusId = state.drawn.get(state.selected)?.ref || undefined;
  setMode('focus');
  if (!state.focusId) searchInput.focus();
};
$('fit').onclick = () => fitView();
$('openInspector').onclick = () => vscode.postMessage({ type: 'command', id: 'expoMap.openInspector' });
$('dir').onclick = () => {
  state.dir = state.dir === 'TB' ? 'LR' : 'TB';
  cy.style(cyStyle());
  render({ kind: 'fit' });
};
$('collapseAll').onclick = () => {
  state.expanded = undefined;
  state.limits.clear();
  render({ kind: 'fit' });
};
const onOption = (): void => {
  state.opts = {
    showExternal: $<HTMLInputElement>('optExternal').checked,
    hidePrimitives: $<HTMLInputElement>('optPrimitives').checked,
    hideRootStubs: $<HTMLInputElement>('optStubs').checked,
  };
  if (state.gi) state.tree = new StructureTree(state.gi, state.opts);
  render();
};
$('optExternal').onchange = onOption;
$('optPrimitives').onchange = onOption;
$('optStubs').onchange = onOption;
$('optFollow').onchange = () => {
  state.follow = $<HTMLInputElement>('optFollow').checked;
  highlightActiveFile(true);
  persist();
};

// Search with autocomplete.
let hits: ReturnType<typeof searchNodes> = [];
let active = 0;
function renderResults(): void {
  if (!hits.length) {
    results.hidden = true;
    return;
  }
  results.innerHTML = hits
    .map(
      (h, i) =>
        `<li role="option" data-i="${i}" class="${i === active ? 'active' : ''}"><span class="dot k-${h.kind}"></span><span class="r-label">${esc(h.label)}</span><span class="r-detail">${esc(h.detail)}</span></li>`,
    )
    .join('');
  results.hidden = false;
}
function runSearch(): void {
  if (!state.gi) return;
  hits = searchNodes(state.gi, searchInput.value, 14);
  active = 0;
  renderResults();
}
function pick(i: number): void {
  const h = hits[i];
  if (!h) return;
  results.hidden = true;
  searchInput.value = h.label;
  searchInput.blur();
  setFocus(h.id);
}
searchInput.addEventListener('input', runSearch);
searchInput.addEventListener('focus', runSearch);
searchInput.addEventListener('blur', () => setTimeout(() => (results.hidden = true), 150));
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    active = (active + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % Math.max(1, hits.length);
    renderResults();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    pick(active);
  } else if (e.key === 'Escape') {
    results.hidden = true;
    searchInput.blur();
  }
});
results.addEventListener('mousedown', (e) => {
  const li = (e.target as HTMLElement).closest('li');
  if (li) {
    e.preventDefault();
    pick(Number(li.dataset.i));
  }
});

document.addEventListener('keydown', (e) => {
  if (document.activeElement === searchInput) return;
  if (e.key === '/') {
    e.preventDefault();
    searchInput.focus();
  } else if (e.key === 'f' || e.key === 'F') {
    fitView();
  } else if (e.key === 'Escape') {
    cy.$(':selected').unselect();
  } else if ((e.key === 'Enter' || e.key === ' ') && state.selected) {
    e.preventDefault();
    if (state.mode === 'structure') toggle(state.selected);
  }
});

// Legend (click to fold it away)
$('legend').title = 'Click to hide or show the legend';
$('legend').onclick = () => $('legend').classList.toggle('folded');
$('legend').innerHTML =
  '<div class="lg-title">Legend</div>' +
  KIND_NAMES.map(([k, name]) => `<div><span class="sw k-${k}"></span>${esc(name)}</div>`).join('') +
  '<div><span class="ln opens"></span>opens route</div><div><span class="ln dotted"></span>auto-added route / instance</div>';

function applyThemeToCss(): void {
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(theme.kind)) root.setProperty(`--k-${k}`, v);
}

let themeTimer: ReturnType<typeof setTimeout> | undefined;
new MutationObserver(() => {
  clearTimeout(themeTimer);
  themeTimer = setTimeout(() => {
    theme = readTheme();
    applyThemeToCss();
    cy.style(cyStyle());
  }, 50);
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });
applyThemeToCss();

// ---------------------------------------------------------------------------
// Messages from the extension
// ---------------------------------------------------------------------------

let firstGraph = true;
window.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data as { type: string; [k: string]: unknown };
  switch (msg.type) {
    case 'graph': {
      state.graph = msg.graph as ProjectGraph;
      state.gi = new GraphIndex(state.graph);
      state.tree = new StructureTree(state.gi, state.opts);
      if (state.focusId && !state.gi.nodes.has(state.focusId)) state.focusId = undefined;
      if (state.follow && state.activeFile && state.mode === 'structure') revealFile(state.activeFile);
      render(firstGraph ? { kind: 'fit' } : { kind: 'keep' });
      if (firstGraph) highlightActiveFile(true);
      firstGraph = false;
      break;
    }
    case 'focus': {
      const id = String(msg.id);
      if (state.gi?.nodes.has(id)) setFocus(id);
      else state.focusId = id;
      break;
    }
    case 'activeFile': {
      state.activeFile = msg.file ? String(msg.file) : undefined;
      if (!state.follow || !state.activeFile || !state.gi) {
        highlightActiveFile(false);
        break;
      }
      const visible = cy.nodes().some((n) => {
        const g = state.gi!.nodes.get(n.data('ref') ?? '');
        return !!g && (g.file === state.activeFile || state.gi!.nodes.get(state.gi!.screenOf(g.id) ?? '')?.file === state.activeFile);
      });
      if (!visible && state.mode === 'structure' && revealFile(state.activeFile)) render();
      highlightActiveFile(true);
      break;
    }
    case 'status': {
      statusEl.textContent = String(msg.text ?? '');
      if (!state.gi) setEmpty(String(msg.text ?? ''));
      break;
    }
  }
});

// The standalone screenshot harness (test/visual) drives the map through this hook.
const w = window as unknown as { __EXPO_MAP_HARNESS__?: boolean; __expoMap?: unknown };
if (w.__EXPO_MAP_HARNESS__) w.__expoMap = { cy, state, toggle, setFocus, setMode };

updateToolbar();
setEmpty('Indexing…');
vscode.postMessage({ type: 'ready' });
