/**
 * The two TreeDataProviders: Routes and Components.
 */
import * as vscode from 'vscode';
import type { ComponentEntry, Origin, ProjectIndex } from '../analyzer';
import type { ProjectService } from '../projectService';
import { ComponentEntryNode, InfoNode, MapNode, PackageNode, routeNodeFor, SectionNode } from './nodes';

/** Shared plumbing: caching roots, change events, status messages. */
abstract class BaseProvider implements vscode.TreeDataProvider<MapNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<MapNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  protected roots: MapNode[] | undefined;
  view: vscode.TreeView<MapNode> | undefined;
  private readonly subscription: vscode.Disposable;

  constructor(protected readonly service: ProjectService) {
    this.subscription = service.onDidChange(() => this.refresh());
  }

  dispose(): void {
    this.subscription.dispose();
    this.emitter.dispose();
  }

  refresh(): void {
    this.roots = undefined;
    this.updateMessage();
    this.emitter.fire(undefined);
  }

  getTreeItem(node: MapNode): vscode.TreeItem {
    return node.item(this.service.index!);
  }

  getChildren(node?: MapNode): MapNode[] {
    const index = this.service.index;
    if (!index) return [];
    if (node) return node.children(index);
    this.roots ??= this.buildRoots(index);
    return this.roots;
  }

  getParent(node: MapNode): MapNode | undefined {
    return node.parent;
  }

  /** Root nodes (cached until the next refresh). */
  protected abstract buildRoots(index: ProjectIndex): MapNode[];

  protected statusMessage(): string | undefined {
    const s = this.service.state;
    if (s.kind === 'noWorkspace') return 'Open a folder containing an Expo app to see its map.';
    if (s.kind === 'indexing') return s.total ? `Indexing… ${s.done}/${s.total} files` : 'Indexing…';
    return undefined;
  }

  protected updateMessage(): void {
    if (this.view) this.view.message = this.statusMessage();
  }
}

export class RoutesProvider extends BaseProvider {
  protected buildRoots(index: ProjectIndex): MapNode[] {
    const tree = index.routeTree();
    if (!tree) {
      return [
        new InfoNode('routes/none', undefined, 'No Expo Router app directory found', 'info', undefined, 'Expo Router routes live in app/ or src/app/ at the workspace root.'),
        new InfoNode('routes/none2', undefined, `Looked for app/ and src/app/ in ${index.root}`, 'search'),
      ];
    }
    return [routeNodeFor(undefined, tree, 'routes')];
  }
}

export class ComponentsProvider extends BaseProvider {
  private filter = '';
  private showExternal: boolean;
  /** When set, only this component is shown (Show Where Used). */
  private focusKey: string | undefined;

  constructor(service: ProjectService) {
    super(service);
    this.showExternal = vscode.workspace.getConfiguration('expoMap').get<boolean>('showExternalComponents', false);
    void vscode.commands.executeCommand('setContext', 'expoMap.showExternal', this.showExternal);
  }

  get isShowingExternal(): boolean {
    return this.showExternal;
  }

  setFilter(text: string): void {
    this.filter = text.trim();
    this.focusKey = undefined;
    void vscode.commands.executeCommand('setContext', 'expoMap.filterActive', !!this.filter);
    this.refresh();
  }

  setShowExternal(show: boolean): void {
    this.showExternal = show;
    void vscode.commands.executeCommand('setContext', 'expoMap.showExternal', show);
    this.refresh();
  }

  /** Show only `origin`'s entry and return its node so the caller can reveal it. */
  focus(origin: Origin): MapNode | undefined {
    this.focusKey = origin.kind === 'local' || origin.kind === 'external' ? origin.key : undefined;
    void vscode.commands.executeCommand('setContext', 'expoMap.filterActive', !!this.focusKey);
    this.refresh();
    const roots = this.getChildren();
    return roots.find((r) => r instanceof ComponentEntryNode);
  }

  clearFocusAndFilter(): void {
    this.focusKey = undefined;
    this.setFilter('');
  }

  protected override statusMessage(): string | undefined {
    const base = super.statusMessage();
    if (base) return base;
    if (this.focusKey) return 'Showing one component. Use “Clear Filter” to see all.';
    if (this.filter) return `Filter: “${this.filter}”`;
    return undefined;
  }

  protected buildRoots(index: ProjectIndex): MapNode[] {
    const local = index.localComponentEntries();
    const external = index.externalComponents();

    if (this.focusKey) {
      const entry = local.find((e) => e.key === this.focusKey) ?? external.find((e) => e.key === this.focusKey);
      if (entry) return [new ComponentEntryNode(undefined, entry, 'focus')];
      return [new InfoNode('focus/none', undefined, 'No usages found', 'info')];
    }

    const f = this.filter.toLowerCase();
    const matches = (e: ComponentEntry): boolean =>
      !f ||
      e.origin.name.toLowerCase().includes(f) ||
      (e.origin.kind === 'external' && e.origin.package.toLowerCase().includes(f)) ||
      (e.origin.kind === 'local' && e.origin.file.toLowerCase().includes(f));
    const localShown = local.filter(matches);

    if (this.view) {
      this.view.description = `${local.length} components${this.showExternal ? `, ${external.length} from packages` : ''}`;
    }

    if (!this.showExternal) {
      if (!localShown.length) return [new InfoNode('components/none', undefined, f ? 'No components match the filter' : 'No components found', 'info')];
      return localShown.map((e) => new ComponentEntryNode(undefined, e, 'components'));
    }

    const extShown = external.filter(matches);
    const byPkg = new Map<string, ComponentEntry[]>();
    for (const e of extShown) {
      const pkg = e.origin.kind === 'external' ? e.origin.package : '?';
      if (!byPkg.has(pkg)) byPkg.set(pkg, []);
      byPkg.get(pkg)!.push(e);
    }
    return [
      new SectionNode('sec:local', 'In this workspace', `${localShown.length}`, 'folder-library', (self) =>
        localShown.map((e) => new ComponentEntryNode(self, e, self.id)),
      ),
      new SectionNode('sec:ext', 'From packages', `${extShown.length}`, 'package', (self) =>
        [...byPkg.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([pkg, entries]) => new PackageNode(self, pkg, entries)),
      ),
    ];
  }
}
