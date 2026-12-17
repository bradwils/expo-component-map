/**
 * The "Expo Map" webview panel: one panel, reused. Sends the project graph to
 * the webview (dist/webview.js) and re-sends it, debounced, when the index
 * changes. The webview does all layout and interaction itself.
 */
import * as vscode from 'vscode';
import { buildGraph } from './analyzer';
import type { ProjectService } from './projectService';

export interface RenderReport {
  mode: string;
  nodeCount: number;
  edgeCount: number;
}

const REFRESH_DEBOUNCE_MS = 400;

export class MapPanel implements vscode.Disposable {
  static readonly viewType = 'expoMap.map';

  private panel: vscode.WebviewPanel | undefined;
  private ready = false;
  private pendingFocus: string | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly renderEmitter = new vscode.EventEmitter<RenderReport>();
  /** Fires every time the webview finished drawing (used by tests). */
  readonly onDidRender = this.renderEmitter.event;
  lastRender: RenderReport | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly service: ProjectService,
  ) {
    this.disposables.push(
      this.renderEmitter,
      service.onDidChange(() => this.scheduleRefresh()),
      vscode.window.onDidChangeActiveTextEditor((e) => this.postActiveFile(e)),
    );
  }

  get isOpen(): boolean {
    return !!this.panel;
  }

  get webviewPanel(): vscode.WebviewPanel | undefined {
    return this.panel;
  }

  /** Open the map (or bring it to the front). */
  show(): void {
    if (this.panel) {
      this.panel.reveal(undefined, true);
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      MapPanel.viewType,
      'Expo Map',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, dist] },
    );
    panel.iconPath = vscode.Uri.joinPath(media, 'expo-map.svg');
    this.panel = panel;
    this.ready = false;
    panel.webview.html = this.html(panel.webview);
    panel.webview.onDidReceiveMessage((m) => this.onMessage(m), null, this.disposables);
    panel.onDidDispose(
      () => {
        this.panel = undefined;
        this.ready = false;
        this.lastRender = undefined;
      },
      null,
      this.disposables,
    );
  }

  /** Focus a component (graph node id / origin key) in the map, if the map is open. */
  focus(id: string): void {
    if (!this.panel) return;
    if (this.ready) void this.panel.webview.postMessage({ type: 'focus', id });
    else this.pendingFocus = id;
  }

  private onMessage(m: { type: string; [k: string]: unknown }): void {
    switch (m.type) {
      case 'ready':
        this.ready = true;
        void this.sendGraph().then(() => {
          this.postActiveFile(vscode.window.activeTextEditor);
          if (this.pendingFocus) {
            void this.panel?.webview.postMessage({ type: 'focus', id: this.pendingFocus });
            this.pendingFocus = undefined;
          }
        });
        break;
      case 'open': {
        const p = new vscode.Position(Number(m.line ?? 0), Number(m.col ?? 0));
        void vscode.window.showTextDocument(vscode.Uri.file(String(m.file)), {
          selection: new vscode.Range(p, p),
          viewColumn: vscode.ViewColumn.One,
          preview: true,
        });
        break;
      }
      case 'command':
        if (m.id === 'expoMap.openInspector') void vscode.commands.executeCommand(String(m.id));
        break;
      case 'rendered':
        this.lastRender = { mode: String(m.mode), nodeCount: Number(m.nodeCount), edgeCount: Number(m.edgeCount) };
        this.renderEmitter.fire(this.lastRender);
        break;
    }
  }

  private scheduleRefresh(): void {
    if (!this.panel || !this.ready) return;
    const s = this.service.state;
    if (s.kind === 'indexing') {
      void this.panel.webview.postMessage({ type: 'status', text: s.total ? `Indexing… ${s.done}/${s.total} files` : 'Indexing…' });
      return;
    }
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.sendGraph(), REFRESH_DEBOUNCE_MS);
  }

  private async sendGraph(): Promise<void> {
    this.refreshTimer = undefined;
    const panel = this.panel;
    if (!panel) return;
    if (this.service.state.kind === 'noWorkspace') {
      void panel.webview.postMessage({ type: 'status', text: 'Open a folder containing an Expo app to see its map.' });
      return;
    }
    await this.service.ready();
    const index = this.service.index;
    if (!index || this.panel !== panel) return;
    await panel.webview.postMessage({ type: 'graph', graph: buildGraph(index) });
  }

  private postActiveFile(editor: vscode.TextEditor | undefined): void {
    if (!this.panel || !this.ready) return;
    // Switching to the map panel itself reports no editor; keep the last highlight then.
    if (!editor || editor.document.uri.scheme !== 'file') return;
    void this.panel.webview.postMessage({ type: 'activeFile', file: editor.document.uri.fsPath });
  }

  private html(webview: vscode.Webview): string {
    const nonce = makeNonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'map.css'));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Expo Map</title>
</head>
<body>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.panel?.dispose();
    this.disposables.forEach((d) => d.dispose());
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
