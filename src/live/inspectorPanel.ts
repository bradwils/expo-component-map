/**
 * "Expo Map: Screen Inspector" webview panel. Owns the whole live pipeline:
 *
 *   panel open  -> check Metro (/status) -> start InspectorProxy -> iframe of the proxy URL
 *   page hover  -> rows over WebSocket -> resolveRows (Metro /symbolicate + static index) -> panel
 *   panel close -> proxy stopped, page listeners removed (the page's socket closes)
 *
 * Nothing here runs until the panel is opened.
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import type { ProjectService } from '../projectService';
import { InspectorProxy, checkDevServer, type PageClient } from './proxy';
import type { FromPage, InspectorConfig, RawRow, ResolvedRow } from './protocol';
import { Symbolicator, resolveRows } from './resolve';

export type InspectorStatus = 'checking' | 'offline' | 'running';

export interface InspectorSelection {
  name: string;
  definedIn?: string;
}

const POLL_MS = 2000;

export class InspectorPanel implements vscode.Disposable {
  static readonly viewType = 'expoMap.inspector';

  private panel: vscode.WebviewPanel | undefined;
  private proxy: InspectorProxy | undefined;
  private symbolicator: Symbolicator | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private namesTimer: NodeJS.Timeout | undefined;
  private status: InspectorStatus = 'checking';
  private appUrl = '';
  private latestSeq = 0;
  private readonly config: Omit<InspectorConfig, 'userComponents'> = { inspect: false, outline: false, showLibrary: false };
  private readonly disposables: vscode.Disposable[] = [];
  private readonly panelDisposables: vscode.Disposable[] = [];
  private readonly renderEmitter = new vscode.EventEmitter<{ status: InspectorStatus; rows?: number }>();
  /** Fires whenever the webview finished rendering a state or a stack (tests). */
  readonly onDidRender = this.renderEmitter.event;
  lastRendered: { status: InspectorStatus; rows?: number } | undefined;
  /** The last rows sent to the webview (tests). */
  lastRows: ResolvedRow[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly service: ProjectService,
    private readonly onSelect?: (sel: InspectorSelection) => void,
  ) {
    this.disposables.push(
      this.renderEmitter,
      service.onDidChange(() => this.scheduleNames()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('expoMap.devServerUrl') && this.panel) void this.restart();
      }),
    );
  }

  get isOpen(): boolean {
    return !!this.panel;
  }

  get webviewPanel(): vscode.WebviewPanel | undefined {
    return this.panel;
  }

  /** The proxy (while running), for tests. */
  get liveProxy(): InspectorProxy | undefined {
    return this.proxy;
  }

  private get target(): string {
    return vscode.workspace.getConfiguration('expoMap').get<string>('devServerUrl', 'http://localhost:8081').replace(/\/+$/, '');
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal(undefined, false);
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel(
      InspectorPanel.viewType,
      'Screen Inspector',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media, dist] },
    );
    panel.iconPath = vscode.Uri.joinPath(media, 'expo-map.svg');
    this.panel = panel;
    panel.webview.onDidReceiveMessage((m) => this.onWebviewMessage(m), null, this.panelDisposables);
    panel.onDidDispose(() => void this.teardown(), null, this.panelDisposables);
    panel.webview.html = this.html(panel.webview, '');
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private async connect(): Promise<void> {
    this.stopPolling();
    this.setStatus('checking');
    const target = this.target;
    if (!(await checkDevServer(target))) {
      if (!this.panel) return;
      this.setStatus('offline');
      this.pollTimer = setInterval(() => {
        void checkDevServer(target).then((up) => {
          if (up && this.panel && this.status === 'offline') void this.connect();
        });
      }, POLL_MS);
      return;
    }
    if (!this.panel) return;
    if (!this.proxy) {
      const script = vscode.Uri.joinPath(this.extensionUri, 'dist', 'inspector.js').fsPath;
      const proxy = new InspectorProxy({ target, inspectorScript: () => fs.readFileSync(script) });
      proxy.on('message', (m, c) => void this.onPageMessage(m, c));
      proxy.on('connect', (c) => {
        proxy.sendTo(c, { type: 'config', ...this.config, userComponents: this.userComponentNames() });
        this.postClients();
      });
      proxy.on('disconnect', () => this.postClients());
      proxy.on('error', () => undefined);
      const local = await proxy.start();
      this.proxy = proxy;
      this.symbolicator = new Symbolicator(target);
      // In remote setups (Codespaces, SSH) this maps the port so the webview can reach it.
      this.appUrl = (await vscode.env.asExternalUri(vscode.Uri.parse(local))).toString(true).replace(/\/$/, '');
      // The CSP must allow framing the proxy origin: re-render the shell once.
      if (this.panel) this.panel.webview.html = this.html(this.panel.webview, new URL(this.appUrl).origin);
      return; // 'ready' from the new document triggers setStatus('running').
    }
    this.setStatus('running');
  }

  private async restart(): Promise<void> {
    await this.stopProxy();
    if (this.panel) this.panel.webview.html = this.html(this.panel.webview, '');
  }

  private async stopProxy(): Promise<void> {
    const p = this.proxy;
    this.proxy = undefined;
    this.symbolicator = undefined;
    this.appUrl = '';
    await p?.stop();
  }

  private stopPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private async teardown(): Promise<void> {
    this.panel = undefined;
    this.stopPolling();
    if (this.namesTimer) clearTimeout(this.namesTimer);
    this.panelDisposables.splice(0).forEach((d) => d.dispose());
    Object.assign(this.config, { inspect: false, outline: false });
    this.lastRendered = undefined;
    this.lastRows = [];
    await this.stopProxy();
  }

  private setStatus(s: InspectorStatus): void {
    this.status = s;
    void this.panel?.webview.postMessage({ type: 'state', status: s, target: this.target, appUrl: s === 'running' ? this.appUrl : '' });
    if (s === 'running') {
      this.postConfig();
      this.postClients();
    }
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------

  private userComponentNames(): string[] {
    const idx = this.service.index;
    return idx ? [...new Set(idx.allComponents().map((c) => c.name))] : [];
  }

  private scheduleNames(): void {
    if (!this.proxy) return;
    if (this.namesTimer) clearTimeout(this.namesTimer);
    this.namesTimer = setTimeout(() => this.pushConfig(), 500);
  }

  private pushConfig(): void {
    this.proxy?.send({ type: 'config', ...this.config, userComponents: this.userComponentNames() });
    this.postConfig();
  }

  private postConfig(): void {
    void this.panel?.webview.postMessage({ type: 'config', ...this.config });
  }

  private postClients(): void {
    void this.panel?.webview.postMessage({ type: 'clients', count: this.proxy?.clientCount ?? 0 });
  }

  private async onPageMessage(m: FromPage, _client: PageClient): Promise<void> {
    switch (m.type) {
      case 'hello':
      case 'route':
        void this.panel?.webview.postMessage({ type: 'route', href: m.href });
        break;
      case 'state':
        this.config.inspect = m.inspect;
        this.config.outline = m.outline;
        this.pushConfig();
        break;
      case 'outline':
        void this.panel?.webview.postMessage({ type: 'outline', count: m.count });
        break;
      case 'stack': {
        this.latestSeq = m.seq;
        const rows = await this.resolve(m.rows);
        if (m.seq !== this.latestSeq && m.reason === 'hover') return; // a newer hover arrived meanwhile
        this.lastRows = rows;
        void this.panel?.webview.postMessage({ type: 'stack', reason: m.reason, rows });
        if (m.reason === 'select') {
          const first = rows.find((r) => r.kind === 'user');
          if (first) this.onSelect?.({ name: first.name, definedIn: first.definedIn?.file });
        }
        break;
      }
    }
  }

  private async resolve(rows: RawRow[]): Promise<ResolvedRow[]> {
    if (this.service.state.kind === 'indexing') await this.service.ready();
    const index = this.service.index;
    const resolved = await resolveRows(rows, { symbolicator: this.symbolicator, index, root: index?.root });
    // Package components that only shared a user component's name are hidden unless "Library" is on.
    return this.config.showLibrary ? resolved : resolved.filter((r) => r.kind !== 'library');
  }

  private onWebviewMessage(m: { type: string; [k: string]: unknown }): void {
    switch (m.type) {
      case 'ready':
        if (this.proxy) this.setStatus('running');
        else void this.connect();
        break;
      case 'rendered':
        this.lastRendered = { status: m.status as InspectorStatus, rows: m.rows as number | undefined };
        this.renderEmitter.fire(this.lastRendered);
        break;
      case 'retry':
        void this.connect();
        break;
      case 'toggle': {
        const key = m.key as keyof typeof this.config;
        if (key in this.config) {
          this.config[key] = !!m.value;
          this.pushConfig();
        }
        break;
      }
      case 'highlight':
        this.proxy?.send({ type: 'highlight', id: (m.id as number | null) ?? null });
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
      case 'openExternal':
        if (this.appUrl) void vscode.env.openExternal(vscode.Uri.parse(this.appUrl + String(m.path ?? '/')));
        break;
      case 'startExpo':
        this.startExpo();
        break;
    }
  }

  private startExpo(): void {
    const root = this.service.index?.root ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    let port = '8081';
    try {
      port = new URL(this.target).port || port;
    } catch {
      /* keep default */
    }
    const term = vscode.window.terminals.find((t) => t.name === 'Expo web') ?? vscode.window.createTerminal({ name: 'Expo web', cwd: root });
    term.show(true);
    term.sendText(`npx expo start --web --port ${port}`);
  }

  // -------------------------------------------------------------------------

  private html(webview: vscode.Webview, frameOrigin: string): string {
    const nonce = makeNonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'dist', 'inspectorView.js'));
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, 'media', 'inspector.css'));
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `frame-src ${frameOrigin || "'none'"}`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Screen Inspector</title>
</head>
<body>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
    void this.teardown();
    this.disposables.forEach((d) => d.dispose());
  }
}

function makeNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 32; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
  return s;
}
