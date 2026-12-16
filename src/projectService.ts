/**
 * Glue between VS Code and the pure analyzer: picks the workspace folder,
 * runs the initial index in the background, and keeps the index up to date
 * with a debounced FileSystemWatcher (only changed files are re-parsed).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ProjectIndex, isIgnoredPath } from './analyzer';

export type ServiceState =
  | { kind: 'noWorkspace' }
  | { kind: 'indexing'; done: number; total: number }
  | { kind: 'ready' };

const DEBOUNCE_MS = 250;

/** Prefer the workspace folder that looks like an Expo Router app. */
function pickRoot(): string | undefined {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const paths = folders.filter((f) => f.uri.scheme === 'file').map((f) => f.uri.fsPath);
  const looksLikeExpo = (p: string): boolean =>
    ['app', path.join('src', 'app'), 'app.json', 'app.config.ts', 'app.config.js'].some((x) => fs.existsSync(path.join(p, x)));
  return paths.find(looksLikeExpo) ?? paths[0];
}

export class ProjectService implements vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  /** Fires after the index changed (initial index, refresh, or file changes). */
  readonly onDidChange = this.changeEmitter.event;

  private _index: ProjectIndex | undefined;
  private _state: ServiceState = { kind: 'noWorkspace' };
  private readonly disposables: vscode.Disposable[] = [];
  private pending = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private indexing: Promise<void> | undefined;

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{ts,tsx,js,jsx,json}');
    const queue = (uri: vscode.Uri): void => this.queue(uri.fsPath);
    watcher.onDidChange(queue, null, this.disposables);
    watcher.onDidCreate(queue, null, this.disposables);
    watcher.onDidDelete(queue, null, this.disposables);
    this.disposables.push(watcher, this.changeEmitter);
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reindex()));
  }

  get index(): ProjectIndex | undefined {
    return this._index;
  }

  get state(): ServiceState {
    return this._state;
  }

  /** Resolves once the current (or a new) full index pass has finished. */
  ready(): Promise<void> {
    if (this.indexing) return this.indexing;
    return this._index ? Promise.resolve() : this.reindex();
  }

  /** Throw away the index and rebuild it from disk. */
  reindex(): Promise<void> {
    const root = pickRoot();
    if (!root) {
      this._index = undefined;
      this._state = { kind: 'noWorkspace' };
      this.changeEmitter.fire();
      return Promise.resolve();
    }
    const index = new ProjectIndex(root);
    this._state = { kind: 'indexing', done: 0, total: 0 };
    this.changeEmitter.fire();
    const run = (async () => {
      let lastFire = 0;
      await index.indexAll((done, total) => {
        this._state = { kind: 'indexing', done, total };
        const now = Date.now();
        if (now - lastFire > 200) {
          lastFire = now;
          this.changeEmitter.fire();
        }
      });
      this._index = index;
      this._state = { kind: 'ready' };
      this.changeEmitter.fire();
    })();
    this.indexing = run;
    const clear = (): void => {
      if (this.indexing === run) this.indexing = undefined;
    };
    run.then(clear, clear);
    return run;
  }

  private queue(file: string): void {
    const index = this._index;
    if (!index) return;
    const base = path.basename(file);
    const isConfig = base === 'tsconfig.json' || base === 'jsconfig.json';
    if (file.endsWith('.json') && !isConfig) return;
    if (isIgnoredPath(index.root, file)) return;
    this.pending.add(file);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
  }

  /** Apply all queued file changes. Exposed for tests. */
  async flush(): Promise<void> {
    this.timer = undefined;
    const index = this._index;
    const files = [...this.pending];
    this.pending.clear();
    if (!index || files.length === 0) return;
    for (const f of files) {
      await index.refreshFile(f);
    }
    this.changeEmitter.fire();
  }

  /** Update the index from an editor's (possibly unsaved) text. */
  updateFromDocument(doc: vscode.TextDocument): void {
    const index = this._index;
    if (!index || doc.uri.scheme !== 'file' || isIgnoredPath(index.root, doc.uri.fsPath)) return;
    index.setFile(doc.uri.fsPath, doc.getText());
    this.changeEmitter.fire();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }
}
