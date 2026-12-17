/**
 * Extension entry point. VS Code calls `activate` once (when the Expo Map
 * views are opened, a command runs, or the workspace contains app.json).
 *
 * Wiring only: the real work happens in `analyzer/` (pure Node) and the
 * tree views in `views/`.
 */
import * as vscode from 'vscode';
import { componentId, componentKey, type Origin } from './analyzer';
import { InspectorPanel } from './live/inspectorPanel';
import { MapPanel } from './mapPanel';
import { ProjectService } from './projectService';
import { OPEN_COMMAND } from './views/common';
import { ComponentEntryNode, type MapNode } from './views/nodes';
import { ComponentsProvider, RoutesProvider } from './views/providers';

/** Returned from `activate` so integration tests can inspect the providers. */
export interface ExpoMapApi {
  service: ProjectService;
  routes: RoutesProvider;
  components: ComponentsProvider;
  componentsView: vscode.TreeView<MapNode>;
  map: MapPanel;
  inspector: InspectorPanel;
  showWhereUsed(editor?: vscode.TextEditor): Promise<Origin | undefined>;
}

const IDENT_CHAIN = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/;

export function activate(context: vscode.ExtensionContext): ExpoMapApi {
  const service = new ProjectService();
  const routes = new RoutesProvider(service);
  const components = new ComponentsProvider(service);

  const routesView = vscode.window.createTreeView('expoMap.routes', { treeDataProvider: routes, showCollapseAll: true });
  const componentsView = vscode.window.createTreeView('expoMap.components', { treeDataProvider: components, showCollapseAll: true });
  routes.view = routesView;
  components.view = componentsView;

  const map = new MapPanel(context.extensionUri, service);

  // Screen Inspector (live web). Selecting a component there focuses it in the Map / Components view.
  const inspector = new InspectorPanel(context.extensionUri, service, (sel) => {
    if (!sel.definedIn) return;
    const origin: Origin = { kind: 'local', key: componentKey(sel.definedIn, sel.name), file: sel.definedIn, name: sel.name };
    if (map.isOpen) map.focus(origin.key);
    if (componentsView.visible) {
      const node = components.focus(origin);
      if (node) void componentsView.reveal(node, { select: true, focus: false, expand: 1 });
    }
  });

  context.subscriptions.push(service, routes, components, routesView, componentsView, map, inspector);

  // Index in the background; the views show "Indexing…" meanwhile.
  void service.reindex();

  const showWhereUsed = async (editor = vscode.window.activeTextEditor): Promise<Origin | undefined> => {
    if (!editor) return undefined;
    await service.ready();
    const index = service.index;
    if (!index) return undefined;
    const doc = editor.document;
    if (doc.isDirty) service.updateFromDocument(doc);

    const pos = editor.selection.active;
    const range = doc.getWordRangeAtPosition(pos, IDENT_CHAIN);
    if (!range) {
      void vscode.window.showInformationMessage('Expo Map: put the cursor on a component name or JSX tag.');
      return undefined;
    }
    // For `NativeTabs.Trigger.Icon` keep the segments up to the one under the cursor.
    const chain = doc.getText(range);
    const offset = doc.offsetAt(pos) - doc.offsetAt(range.start);
    const segments = chain.split('.');
    let upto = segments.length;
    for (let i = 0, acc = 0; i < segments.length; i++) {
      acc += segments[i].length;
      if (offset <= acc) {
        upto = i + 1;
        break;
      }
      acc += 1;
    }
    const name = segments.slice(0, upto).join('.');

    let origin: Origin = index.resolveName(doc.uri.fsPath, name);
    if (origin.kind !== 'local' && origin.kind !== 'external') {
      // Not imported here: fall back to any component with that name.
      const candidates = index.allComponents().filter((c) => c.name === name);
      let pick = candidates[0];
      if (candidates.length > 1) {
        const chosen = await vscode.window.showQuickPick(
          candidates.map((c) => ({ label: c.name, description: vscode.workspace.asRelativePath(c.file), def: c })),
          { placeHolder: `Several components are named ${name}` },
        );
        pick = chosen?.def as typeof pick;
      }
      if (!pick) {
        void vscode.window.showInformationMessage(`Expo Map: “${name}” is not a component Expo Map can trace.`);
        return undefined;
      }
      origin = { kind: 'local', key: componentKey(pick.file, componentId(pick)), file: pick.file, name: pick.name };
    }

    map.focus(origin.key);
    const node = components.focus(origin);
    await vscode.commands.executeCommand('expoMap.components.focus');
    if (node) await componentsView.reveal(node, { select: true, focus: true, expand: 2 });
    return origin;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(OPEN_COMMAND, async (file: string, line = 0, col = 0) => {
      const p = new vscode.Position(line, col);
      await vscode.window.showTextDocument(vscode.Uri.file(file), { selection: new vscode.Range(p, p), preview: true });
    }),
    vscode.commands.registerCommand('expoMap.refresh', () => service.reindex()),
    vscode.commands.registerCommand('expoMap.filterComponents', async () => {
      const text = await vscode.window.showInputBox({
        title: 'Filter components',
        prompt: 'Show components whose name, file or package contains this text (empty = show all)',
        placeHolder: 'e.g. Card, NativeTabs, expo-router',
      });
      if (text !== undefined) components.setFilter(text);
    }),
    vscode.commands.registerCommand('expoMap.clearFilter', () => components.clearFocusAndFilter()),
    vscode.commands.registerCommand('expoMap.showExternal', () => components.setShowExternal(true)),
    vscode.commands.registerCommand('expoMap.hideExternal', () => components.setShowExternal(false)),
    vscode.commands.registerCommand('expoMap.showWhereUsed', () => showWhereUsed()),
    vscode.commands.registerCommand('expoMap.openMap', () => map.show()),
    vscode.commands.registerCommand('expoMap.openInspector', () => inspector.show()),
    // Selecting a component in the tree focuses it in the map (when the map is open).
    componentsView.onDidChangeSelection((e) => {
      const node = e.selection[0];
      if (node instanceof ComponentEntryNode && map.isOpen) map.focus(node.entry.key);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('expoMap.showExternalComponents')) {
        components.setShowExternal(vscode.workspace.getConfiguration('expoMap').get<boolean>('showExternalComponents', false));
      }
    }),
  );

  return { service, routes, components, componentsView, map, inspector, showWhereUsed };
}

export function deactivate(): void {
  // Everything is disposed through context.subscriptions.
}
