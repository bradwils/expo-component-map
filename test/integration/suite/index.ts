/**
 * Integration smoke test. Runs inside a real VS Code extension host with the
 * basic-app fixture open. Uses plain node:assert (no mocha) to stay small.
 */
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ExpoMapApi } from '../../../src/extension';
import { ProjectService } from '../../../src/projectService';
import type { MapNode } from '../../../src/views/nodes';

type Step = { name: string; fn: () => Promise<void> };

const label = (api: ExpoMapApi, n: MapNode, provider: 'routes' | 'components'): string => {
  const item = api[provider].getTreeItem(n);
  return typeof item.label === 'string' ? item.label : item.label?.label ?? '';
};
const description = (api: ExpoMapApi, n: MapNode, provider: 'routes' | 'components'): string =>
  String(api[provider].getTreeItem(n).description ?? '');

async function waitFor(cond: () => boolean, ms = 8000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Every tree item id below `nodes` (expanding up to `depth` levels). */
function collectIds(api: ExpoMapApi, provider: 'routes' | 'components', nodes: MapNode[], depth: number, out: string[] = []): string[] {
  for (const n of nodes) {
    out.push(String(api[provider].getTreeItem(n).id));
    if (depth > 0) collectIds(api, provider, api[provider].getChildren(n), depth - 1, out);
  }
  return out;
}

const duplicates = (ids: string[]): string[] => ids.filter((id, i) => ids.indexOf(id) !== i);

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<ExpoMapApi>('local.expo-component-map');
  assert.ok(ext, 'extension is installed in the test host');
  const api = await ext.activate();
  await api.service.ready();
  const root = vscode.workspace.workspaceFolders![0].uri.fsPath;

  const steps: Step[] = [
    {
      name: 'Routes view returns the src/app tree with layouts and navigators',
      fn: async () => {
        const roots = api.routes.getChildren();
        assert.equal(roots.length, 1);
        assert.equal(label(api, roots[0], 'routes'), 'src/app/');
        const top = api.routes.getChildren(roots[0]);
        const names = top.map((n) => label(api, n, 'routes'));
        assert.equal(names[0], '_layout');
        assert.ok(names.includes('(tabs)/'), names.join(','));
        assert.match(description(api, top[0], 'routes'), /Stack/);
        const tabs = top.find((n) => label(api, n, 'routes') === '(tabs)/')!;
        const tabsLayout = api.routes.getChildren(tabs)[0];
        assert.match(description(api, tabsLayout, 'routes'), /NativeTabs \(in app-tabs\.tsx\)/);
        const navigator = api.routes.getChildren(tabsLayout)[0];
        const triggers = api.routes.getChildren(navigator).filter((n) => label(api, n, 'routes') === '<NativeTabs.Trigger>');
        assert.equal(triggers.length, 4);
        const homeChildren = api.routes.getChildren(triggers[0]).map((n) => label(api, n, 'routes'));
        assert.deepEqual(homeChildren, ['<NativeTabs.Trigger.Icon>', '<NativeTabs.Trigger.Label>', 'Route: src/app/(tabs)/index.tsx']);
      },
    },
    {
      name: 'Components view lists workspace components with Renders / Used in',
      fn: async () => {
        const roots = api.components.getChildren();
        const card = roots.find((n) => label(api, n, 'components') === 'Card');
        assert.ok(card, 'Card listed');
        const kids = api.components.getChildren(card).map((n) => label(api, n, 'components'));
        assert.deepEqual(kids, ['Renders', 'Used in (5)']);
      },
    },
    {
      name: 'Package components toggle shows expo-router/native-tabs',
      fn: async () => {
        api.components.setShowExternal(true);
        try {
          const [local, packages] = api.components.getChildren();
          assert.equal(label(api, local, 'components'), 'In this workspace');
          const pkgs = api.components.getChildren(packages).map((n) => label(api, n, 'components'));
          assert.ok(pkgs.includes('expo-router/native-tabs'), pkgs.join(','));
        } finally {
          api.components.setShowExternal(false);
        }
      },
    },
    {
      name: 'Show Where Used on NativeTabs.Trigger reveals it in the Components view',
      fn: async () => {
        const doc = await vscode.workspace.openTextDocument(path.join(root, 'src/components/app-tabs.tsx'));
        const editor = await vscode.window.showTextDocument(doc);
        const line = doc.lineAt(6).text; // <NativeTabs.Trigger name="index">
        const col = line.indexOf('Trigger') + 2;
        editor.selection = new vscode.Selection(6, col, 6, col);
        const origin = await api.showWhereUsed(editor);
        assert.equal(origin?.key, 'ext:expo-router/native-tabs#NativeTabs.Trigger');
        const roots = api.components.getChildren();
        assert.equal(label(api, roots[0], 'components'), 'NativeTabs.Trigger');
        assert.equal(api.components.getChildren(roots[0]).length, 4);
        api.components.clearFocusAndFilter();
      },
    },
    {
      name: 'Expo Map: Open Map shows the webview, which renders the graph and can focus a component',
      fn: async () => {
        await vscode.commands.executeCommand('expoMap.openMap');
        assert.ok(api.map.isOpen, 'panel exists');
        const panel = api.map.webviewPanel!;
        assert.equal(panel.viewType, 'expoMap.map');
        await waitFor(() => (api.map.lastRender?.nodeCount ?? 0) > 0, 20000);
        assert.equal(api.map.lastRender!.mode, 'structure');
        assert.ok(api.map.lastRender!.edgeCount > 0);

        // Running the command again reuses the panel.
        await vscode.commands.executeCommand('expoMap.openMap');
        assert.equal(api.map.webviewPanel, panel);

        api.map.focus('ext:expo-router/native-tabs#NativeTabs.Trigger');
        await waitFor(() => api.map.lastRender?.mode === 'focus', 10000);
        assert.ok(api.map.lastRender!.nodeCount > 4, `focus drew ${api.map.lastRender!.nodeCount} nodes`);

        panel.dispose();
        await waitFor(() => !api.map.isOpen);
      },
    },
    {
      name: 'Creating and deleting a route file updates the index incrementally',
      fn: async () => {
        const file = path.join(root, 'src/app/(tabs)/tmp-integration.tsx');
        const card = () => api.service.index!.usagesOfKey(`${path.join(root, 'src/components/Card.tsx')}#Card`).length;
        const before = card();
        fs.writeFileSync(file, `import { Card } from '@/components';\nexport default function Tmp() { return <Card title="tmp" />; }\n`);
        try {
          await waitFor(() => card() === before + 1);
        } finally {
          fs.unlinkSync(file);
        }
        await waitFor(() => card() === before);
      },
    },
    {
      name: 'Renaming and deleting a folder updates the index (watcher sees folders)',
      fn: async () => {
        const dirA = path.join(root, 'src/components/tmp-folder-a');
        const dirB = path.join(root, 'src/components/tmp-folder-b');
        const has = (f: string) => !!api.service.index!.getFile(f);
        fs.mkdirSync(dirA, { recursive: true });
        fs.writeFileSync(path.join(dirA, 'TmpWidget.tsx'), `export function TmpWidget() { return null; }\n`);
        try {
          await waitFor(() => has(path.join(dirA, 'TmpWidget.tsx')));
          fs.renameSync(dirA, dirB);
          await waitFor(() => !has(path.join(dirA, 'TmpWidget.tsx')) && has(path.join(dirB, 'TmpWidget.tsx')));
        } finally {
          fs.rmSync(dirA, { recursive: true, force: true });
          fs.rmSync(dirB, { recursive: true, force: true });
        }
        await waitFor(() => !has(path.join(dirB, 'TmpWidget.tsx')));
      },
    },
    {
      name: 'Changes made while the first index is being built are not lost',
      fn: async () => {
        const file = path.join(root, 'src/components/TmpDuringIndex.tsx');
        const svc = new ProjectService();
        try {
          let wrote = false;
          const sub = svc.onDidChange(() => {
            // First progress report: the file list has been read, parsing is under way.
            if (!wrote && svc.state.kind === 'indexing' && svc.state.total > 0) {
              wrote = true;
              fs.writeFileSync(file, `export function TmpDuringIndex() { return null; }\n`);
              (svc as unknown as { queue(f: string): void }).queue(file); // the watcher event, arriving mid-index
            }
          });
          await svc.reindex();
          sub.dispose();
          assert.ok(wrote, 'saw an indexing progress event');
          // Applied before reindex() resolves (not just later via a debounced watcher event).
          assert.ok(svc.index?.getFile(file), 'file changed during indexing is in the index');
        } finally {
          svc.dispose();
          fs.rmSync(file, { force: true });
        }
      },
    },
    {
      name: 'Unsaved editor text is dropped from the index when the editor is closed without saving',
      fn: async () => {
        const file = path.join(root, 'src/app/tmp-unsaved.tsx');
        const card = () => api.service.index!.usagesOfKey(`${path.join(root, 'src/components/Card.tsx')}#Card`).length;
        fs.writeFileSync(file, `export default function TmpUnsaved() { return null; }\n`);
        try {
          await waitFor(() => !!api.service.index!.getFile(file));
          const before = card();
          const doc = await vscode.workspace.openTextDocument(file);
          const editor = await vscode.window.showTextDocument(doc);
          await editor.edit((e) =>
            e.replace(
              new vscode.Range(0, 0, doc.lineCount, 0),
              `import { Card } from '@/components';\nexport default function TmpUnsaved() { return <Card title="unsaved" />; }\n`,
            ),
          );
          editor.selection = new vscode.Selection(1, 50, 1, 50); // on "Card"
          await api.showWhereUsed(editor); // pushes the unsaved text into the index
          api.components.clearFocusAndFilter();
          assert.equal(card(), before + 1);
          await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
          await waitFor(() => card() === before);
        } finally {
          fs.rmSync(file, { force: true });
        }
      },
    },
    {
      name: 'Tree item ids are unique (docs.tsx next to docs/, same-named nested components)',
      fn: async () => {
        const files = {
          'src/app/tmpdocs.tsx': `export default function DocsFile() { return null; }\n`,
          'src/app/tmpdocs/index.tsx': `export default function DocsIndex() { return null; }\n`,
          'src/components/TmpDupes.tsx': `export function ListA() { function Item() { return <ListB />; } return <Item />; }\nexport function ListB() { function Item() { return <ListA />; } return <Item />; }\n`,
        };
        for (const [rel, text] of Object.entries(files)) {
          fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
          fs.writeFileSync(path.join(root, rel), text);
        }
        try {
          await waitFor(() => Object.keys(files).every((rel) => !!api.service.index!.getFile(path.join(root, rel))));
          await waitFor(() => api.components.getChildren().filter((n) => label(api, n, 'components') === 'Item').length === 2);
          const routeIds = collectIds(api, 'routes', api.routes.getChildren(), 3);
          assert.ok(routeIds.length > 10);
          assert.deepEqual(duplicates(routeIds), []);
          const componentIds = collectIds(api, 'components', api.components.getChildren(), 0);
          assert.deepEqual(duplicates(componentIds), []);
        } finally {
          fs.rmSync(path.join(root, 'src/app/tmpdocs'), { recursive: true, force: true });
          for (const rel of Object.keys(files)) fs.rmSync(path.join(root, rel), { force: true });
        }
        await waitFor(() => !api.service.index!.getFile(path.join(root, 'src/components/TmpDupes.tsx')));
      },
    },
  ];

  const failures: string[] = [];
  for (const s of steps) {
    try {
      await s.fn();
      console.log(`  ✔ ${s.name}`);
    } catch (e) {
      console.log(`  ✖ ${s.name}\n    ${(e as Error).stack ?? e}`);
      failures.push(s.name);
    }
  }
  console.log(`integration: ${steps.length - failures.length} passed, ${failures.length} failed`);
  if (failures.length) throw new Error(`${failures.length} integration step(s) failed`);
}
