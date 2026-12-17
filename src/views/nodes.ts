/**
 * Tree node classes used by both views.
 *
 * Every node knows its parent (needed for `TreeView.reveal`) and has a stable
 * `id` built from its parent's id, so VS Code keeps expansion state across
 * refreshes. Children are computed lazily when a node is expanded.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import {
  componentId,
  componentKey,
  enclosingIdOf,
  type ComponentDef,
  type ComponentEntry,
  type LayoutInfo,
  type NavigatorConfigNode,
  type ProjectIndex,
  type RenderNode,
  type RouteNode,
  type UsageSite,
} from '../analyzer';
import { formatProps, jsxTreeItem, openCommand, originLabel, relPath, textSuffix, usageId } from './common';

const { Collapsed, Expanded, None } = vscode.TreeItemCollapsibleState;

export abstract class MapNode {
  constructor(
    readonly id: string,
    readonly parent: MapNode | undefined,
  ) {}
  abstract item(index: ProjectIndex): vscode.TreeItem;
  children(_index: ProjectIndex): MapNode[] {
    return [];
  }
  /** Finish a TreeItem: attach the stable id. */
  protected done(item: vscode.TreeItem): vscode.TreeItem {
    item.id = this.id;
    return item;
  }
}

/** A plain message row (empty states, hints). */
export class InfoNode extends MapNode {
  constructor(
    id: string,
    parent: MapNode | undefined,
    private readonly label: string,
    private readonly icon = 'info',
    private readonly command?: vscode.Command,
    private readonly tooltip?: string,
  ) {
    super(id, parent);
  }
  item(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label, None);
    item.iconPath = new vscode.ThemeIcon(this.icon);
    item.command = this.command;
    item.tooltip = this.tooltip;
    return this.done(item);
  }
}

// ---------------------------------------------------------------------------
// Render trees (shared)
// ---------------------------------------------------------------------------

/** A component definition that can be expanded into what it renders. */
export class ComponentRefNode extends MapNode {
  constructor(
    parent: MapNode,
    readonly def: ComponentDef,
    /** Component keys on the path from the root, to stop infinite recursion. */
    private readonly ancestry: string[],
    private readonly role: string,
  ) {
    super(`${parent.id}/ref:${componentKey(def.file, componentId(def))}`, parent);
  }
  private get key(): string {
    return componentKey(this.def.file, componentId(this.def));
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const recursive = this.ancestry.includes(this.key);
    const item = new vscode.TreeItem(this.def.name, recursive ? None : Collapsed);
    item.description = `${this.role} · ${relPath(index, this.def.file)}:${this.def.pos.line + 1}${recursive ? ' (recursive)' : ''}`;
    item.iconPath = new vscode.ThemeIcon('symbol-class');
    item.command = openCommand(this.def.file, this.def.pos);
    item.tooltip = `${this.def.name}${this.def.wrapper ? ` (${this.def.wrapper})` : ''}\nExpand to see what it renders.`;
    item.contextValue = 'component';
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    if (this.ancestry.includes(this.key)) return [];
    const tree = index.renderTree(this.def);
    if (tree.length === 0) return [new InfoNode(`${this.id}/empty`, this, 'Renders no JSX', 'circle-slash')];
    const anc = [...this.ancestry, this.key];
    return tree.map((n) => new JsxNode(this, n, anc));
  }
}

/** One JSX element in a render tree. Local components can be expanded into their own render tree. */
export class JsxNode extends MapNode {
  constructor(
    parent: MapNode,
    readonly node: RenderNode,
    private readonly ancestry: string[],
  ) {
    super(`${parent.id}/jsx:${usageId(node.file, node.usage)}`, parent);
  }
  private localDef(index: ProjectIndex): ComponentDef | undefined {
    const o = this.node.origin;
    return o.kind === 'local' ? index.findComponentByKey(o.key) : undefined;
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const expandable = this.node.children.length > 0 || !!this.localDef(index);
    return this.done(jsxTreeItem(index, this.node.file, this.node.usage, this.node.origin, expandable));
  }
  children(index: ProjectIndex): MapNode[] {
    const out: MapNode[] = this.node.children.map((c) => new JsxNode(this, c, this.ancestry));
    const def = this.localDef(index);
    if (def) {
      const ref = new ComponentRefNode(this, def, this.ancestry, 'definition');
      if (out.length === 0) return ref.children(index); // inline when there are no JSX children
      out.push(ref);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Routes view
// ---------------------------------------------------------------------------

export function routeNodeFor(parent: MapNode | undefined, route: RouteNode, parentId: string): MapNode {
  if (route.kind === 'directory' || route.kind === 'group') return new RouteDirNode(parent, route, parentId);
  if (route.kind === 'layout') return new LayoutNode(parent, route, parentId);
  return new RouteFileNode(parent, route, parentId);
}

export class RouteDirNode extends MapNode {
  constructor(
    parent: MapNode | undefined,
    readonly route: RouteNode,
    parentId: string,
  ) {
    // Kind-prefixed: `docs.tsx` and a sibling `docs/` folder must not share an id.
    super(`${parentId}/d:${route.segment}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const isRoot = !this.parent;
    const label = isRoot ? `${relPath(index, this.route.path)}/` : `${this.route.segment}/`;
    const item = new vscode.TreeItem(label, isRoot || this.route.kind === 'group' ? Expanded : Collapsed);
    if (this.route.kind === 'group') {
      item.description = 'group (no URL segment)';
      item.iconPath = new vscode.ThemeIcon('symbol-namespace');
    } else {
      item.description = this.route.dynamic ? `${this.route.url} · dynamic` : this.route.url;
      item.iconPath = vscode.ThemeIcon.Folder;
    }
    item.resourceUri = vscode.Uri.file(this.route.path);
    item.tooltip = `${relPath(index, this.route.path) || '.'}\nURL: ${this.route.url}`;
    return this.done(item);
  }
  children(): MapNode[] {
    return this.route.children.map((c) => routeNodeFor(this, c, this.id));
  }
}

const ROUTE_ICONS: Record<string, string> = {
  screen: 'file-code',
  notFound: 'warning',
  html: 'globe',
  api: 'cloud',
  special: 'gear',
};

const ROUTE_ROLE: Record<string, string> = {
  notFound: 'not-found screen',
  html: 'web root HTML',
  api: 'API route',
  special: 'special file',
};

export class RouteFileNode extends MapNode {
  constructor(
    parent: MapNode | undefined,
    readonly route: RouteNode,
    parentId: string,
  ) {
    super(`${parentId}/f:${route.segment}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const r = this.route;
    const item = new vscode.TreeItem(r.segment, Collapsed);
    const bits: string[] = [];
    if (ROUTE_ROLE[r.kind]) bits.push(ROUTE_ROLE[r.kind]);
    else bits.push(r.url);
    if (r.dynamic === 'single') bits.push('dynamic');
    if (r.dynamic === 'catchAll') bits.push('catch-all');
    if (r.platforms?.length) bits.push(`+ ${r.platforms.map((p) => p.platform).join(', ')}`);
    const screen = index.defaultExportComponent(r.path);
    if (screen) bits.push(`→ ${screen.name}`);
    item.description = bits.join(' · ');
    item.iconPath = new vscode.ThemeIcon(ROUTE_ICONS[r.kind] ?? 'file');
    item.command = openCommand(r.path);
    item.tooltip = `${relPath(index, r.path)}\nURL: ${r.url}${screen ? `\nScreen component: ${screen.name}` : ''}`;
    item.contextValue = `route.${r.kind}`;
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    const out: MapNode[] = [];
    const screen = index.defaultExportComponent(this.route.path);
    if (screen) out.push(new ComponentRefNode(this, screen, [], 'screen component'));
    else out.push(new InfoNode(`${this.id}/noscreen`, this, 'No default-exported component found', 'circle-slash'));
    for (const p of this.route.platforms ?? []) {
      const def = index.defaultExportComponent(p.file);
      if (def) out.push(new ComponentRefNode(this, def, [], `${p.platform} variant`));
      else out.push(new InfoNode(`${this.id}/${p.platform}`, this, `${p.platform} variant: ${path.basename(p.file)}`, 'device-mobile', openCommand(p.file)));
    }
    return out;
  }
}

export class LayoutNode extends MapNode {
  constructor(
    parent: MapNode | undefined,
    readonly route: RouteNode,
    parentId: string,
  ) {
    super(`${parentId}/l:${route.segment}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const info = index.layoutInfo(this.route.path);
    const item = new vscode.TreeItem('_layout', Expanded);
    const via = info.navigatorFile && info.navigatorFile !== this.route.path ? ` (in ${path.basename(info.navigatorFile)})` : '';
    item.description = info.navigator === 'None' ? 'no navigator found' : `${info.navigator}${via}`;
    item.iconPath = new vscode.ThemeIcon('layout');
    item.command = openCommand(this.route.path);
    item.tooltip = `${relPath(index, this.route.path)}\nNavigator: ${info.navigator}${info.navigatorFile ? `\nRendered in: ${relPath(index, info.navigatorFile)}` : ''}`;
    item.contextValue = 'route.layout';
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    const info = index.layoutInfo(this.route.path);
    const out: MapNode[] = [];
    if (info.navigatorUsage) out.push(new NavigatorNode(this, info));
    const def = index.defaultExportComponent(this.route.path);
    if (def) out.push(new ComponentRefNode(this, def, [], 'layout component'));
    return out;
  }
}

/** `<NativeTabs>` / `<Stack>` itself; children are its configuration JSX. */
export class NavigatorNode extends MapNode {
  constructor(
    parent: MapNode,
    private readonly info: LayoutInfo,
  ) {
    super(`${parent.id}/navigator`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const u = this.info.navigatorUsage!;
    const item = jsxTreeItem(index, this.info.navigatorFile!, u, this.info.navigatorOrigin!, this.info.config.length > 0);
    item.collapsibleState = this.info.config.length > 0 ? Expanded : None;
    const count = this.info.config.filter((c) => typeof c.usage.props.name === 'string' && c.usage.viaProp === undefined).length;
    item.description = `${count} screen${count === 1 ? '' : 's'} configured · ${originLabel(index, this.info.navigatorOrigin!)}`;
    item.contextValue = 'navigator';
    return this.done(item);
  }
  children(): MapNode[] {
    return this.info.config.map((c) => new ConfigNode(this, c));
  }
}

/** A JSX element inside a navigator, e.g. `<NativeTabs.Trigger name="index">`. */
export class ConfigNode extends MapNode {
  constructor(
    parent: MapNode,
    private readonly cfg: NavigatorConfigNode,
  ) {
    super(`${parent.id}/cfg:${cfg.usage.index}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const { usage, origin, target, children } = this.cfg;
    const name = usage.props.name;
    const hasChildren = children.length > 0 || !!target;
    const item = jsxTreeItem(index, this.cfg.file, usage, origin, hasChildren);
    if (typeof name === 'string' && usage.viaProp === undefined) {
      const rest = { ...usage.props };
      delete rest.name;
      const restText = formatProps(rest, 50);
      item.description = [
        `"${name}"`,
        target ? `→ ${relPath(index, target)}` : '→ (route not found)',
        restText,
      ]
        .filter(Boolean)
        .join('  ');
    } else {
      item.description = (formatProps(usage.props) + textSuffix(usage)).trim() || originLabel(index, origin);
    }
    item.collapsibleState = hasChildren ? Expanded : None;
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    const out: MapNode[] = this.cfg.children.map((c) => new ConfigNode(this, c));
    if (this.cfg.target) {
      out.push(
        new InfoNode(`${this.id}/target`, this, `Route: ${relPath(index, this.cfg.target)}`, 'arrow-right', openCommand(this.cfg.target), 'Open the route file this screen name points to'),
      );
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// Components view
// ---------------------------------------------------------------------------

/** Top-level section ("In this workspace", "From packages"). */
export class SectionNode extends MapNode {
  constructor(
    id: string,
    private readonly label: string,
    private readonly description: string,
    private readonly icon: string,
    private readonly makeChildren: (self: SectionNode) => MapNode[],
  ) {
    super(id, undefined);
  }
  item(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.label, Expanded);
    item.description = this.description;
    item.iconPath = new vscode.ThemeIcon(this.icon);
    return this.done(item);
  }
  children(): MapNode[] {
    return this.makeChildren(this);
  }
}

/** A package such as `expo-router/native-tabs`, grouping its components. */
export class PackageNode extends MapNode {
  constructor(
    parent: MapNode,
    readonly pkg: string,
    readonly entries: ComponentEntry[],
  ) {
    super(`${parent.id}/pkg:${pkg}`, parent);
  }
  item(): vscode.TreeItem {
    const item = new vscode.TreeItem(this.pkg, Collapsed);
    const uses = this.entries.reduce((n, e) => n + e.usages.length, 0);
    item.description = `${this.entries.length} component${this.entries.length === 1 ? '' : 's'} · ${uses} uses`;
    item.iconPath = new vscode.ThemeIcon('package');
    return this.done(item);
  }
  children(): MapNode[] {
    return this.entries.map((e) => new ComponentEntryNode(this, e, this.id));
  }
}

/** A component (local or from a package) with "Renders" and "Used in" children. */
export class ComponentEntryNode extends MapNode {
  constructor(
    parent: MapNode | undefined,
    readonly entry: ComponentEntry,
    parentId: string,
  ) {
    super(`${parentId}/c:${entry.key}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const { entry } = this;
    const n = entry.usages.length;
    const uses = `${n} use${n === 1 ? '' : 's'}`;
    const item = new vscode.TreeItem(entry.origin.name, Collapsed);
    if (entry.def) {
      const d = entry.def;
      item.description = `${uses} · ${relPath(index, d.file)}:${d.pos.line + 1}${d.wrapper ? ` · ${d.wrapper}` : ''}`;
      item.iconPath = new vscode.ThemeIcon('symbol-class');
      item.command = openCommand(d.file, d.pos);
      item.tooltip = `${d.name} — ${relPath(index, d.file)}:${d.pos.line + 1}\n${uses}`;
      item.contextValue = 'component.local';
    } else {
      item.description = `${uses} · ${originLabel(index, entry.origin)}`;
      item.iconPath = new vscode.ThemeIcon('package');
      item.tooltip = `${entry.origin.name} from ${originLabel(index, entry.origin)}\n${uses}`;
      item.contextValue = 'component.external';
    }
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    const { entry } = this;
    if (!entry.def) return entry.usages.map((u) => new UsageSiteNode(this, u));
    const out: MapNode[] = [new RendersGroupNode(this, entry.def), new UsedInGroupNode(this, entry.usages)];
    const variants = index.platformVariants(entry.def);
    for (const v of variants) {
      out.push(new InfoNode(`${this.id}/variant:${v.file}`, this, `Platform variant: ${path.basename(v.file)}`, 'device-mobile', openCommand(v.file, v.pos)));
    }
    return out;
  }
}

export class RendersGroupNode extends MapNode {
  constructor(
    parent: MapNode,
    private readonly def: ComponentDef,
  ) {
    super(`${parent.id}/renders`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const tree = index.renderTree(this.def);
    const item = new vscode.TreeItem('Renders', tree.length ? Collapsed : None);
    const id = componentId(this.def);
    const count = index.getFile(this.def.file)?.jsx.filter((u) => enclosingIdOf(u) === id).length ?? 0;
    item.description = count ? `${count} element${count === 1 ? '' : 's'}` : 'nothing';
    item.iconPath = new vscode.ThemeIcon('list-tree');
    return this.done(item);
  }
  children(index: ProjectIndex): MapNode[] {
    const anc = [componentKey(this.def.file, componentId(this.def))];
    return index.renderTree(this.def).map((n) => new JsxNode(this, n, anc));
  }
}

export class UsedInGroupNode extends MapNode {
  constructor(
    parent: MapNode,
    private readonly usages: UsageSite[],
  ) {
    super(`${parent.id}/usedIn`, parent);
  }
  item(): vscode.TreeItem {
    const item = new vscode.TreeItem(`Used in (${this.usages.length})`, this.usages.length ? Collapsed : None);
    item.iconPath = new vscode.ThemeIcon('references');
    if (!this.usages.length) item.description = 'not used in any JSX';
    return this.done(item);
  }
  children(): MapNode[] {
    return this.usages.map((u) => new UsageSiteNode(this, u));
  }
}

/** One place where a component is used: `src/app/(tabs)/index.tsx:9`. */
export class UsageSiteNode extends MapNode {
  constructor(
    parent: MapNode,
    private readonly site: UsageSite,
  ) {
    const ref = site.kind === 'reference' ? `:ref@${site.usage.pos.line}:${site.usage.pos.col}` : '';
    super(`${parent.id}/u:${usageId(site.file, site.usage)}${ref}`, parent);
  }
  item(index: ProjectIndex): vscode.TreeItem {
    const { file, usage } = this.site;
    const item = new vscode.TreeItem(`${relPath(index, file)}:${usage.pos.line + 1}`, None);
    const where = usage.enclosing ? `in ${usage.enclosing}` : '';
    const parentTag = usage.parent >= 0 ? index.getFile(file)?.jsx[usage.parent]?.tag : undefined;
    if (this.site.kind === 'reference') {
      // `ItemSeparatorComponent={Sep}`: passed to another component, not rendered as <Sep/> here.
      item.description = [where, `passed as ${this.site.prop}={${usage.tag}}${parentTag ? ` to <${parentTag}>` : ''}`]
        .filter(Boolean)
        .join(' · ');
    } else {
      item.description = [where, parentTag ? `inside <${parentTag}>` : '', `<${usage.tag}${formatProps(usage.props, 40) ? ' ' + formatProps(usage.props, 40) : ''}>`]
        .filter(Boolean)
        .join(' · ');
    }
    item.iconPath = new vscode.ThemeIcon('location');
    item.command = openCommand(file, usage.pos);
    item.tooltip = `${relPath(index, file)}:${usage.pos.line + 1}:${usage.pos.col + 1}`;
    return this.done(item);
  }
}
