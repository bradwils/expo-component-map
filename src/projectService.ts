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
  /** Root of the index being built by `reindex` (changes are queued against it meanwhile). */
  private indexingRoot: string | undefined;
  private generation = 0;
  /** Files whose unsaved editor text was pushed into the index (re-read from disk when closed). */
  private readonly fromEditor = new Set<string>();

  constructor() {
    // `**/*` (not `**/*.{ts,…}`) so folder creates/deletes/renames are seen too.
    const watcher = vscode.workspace.createFileSystemWatcher('**/*');
    const queue = (uri: vscode.Uri): void => this.queue(uri.fsPath);
    watcher.onDidChange(queue, null, this.disposables);
    watcher.onDidCreate(queue, null, this.disposables);
    watcher.onDidDelete(queue, null, this.disposables);
    this.disposables.push(watcher, this.changeEmitter);
    this.disposables.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reindex()));
    // Closing (or reverting) an editor without saving: drop its unsaved text
    // from the index by re-reading the file from disk.
    const backToDisk = (doc: vscode.TextDocument): void => {
      if (doc.uri.scheme === 'file' && this.fromEditor.delete(doc.uri.fsPath)) this.queue(doc.uri.fsPath);
    };
    this.disposables.push(
      vscode.workspace.onDidCloseTextDocument(backToDisk),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!e.document.isDirty) backToDisk(e.document);
      }),
    );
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
    const generation = ++this.generation;
    this.indexingRoot = index.root;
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
      if (generation !== this.generation) {
        // Superseded by a newer reindex: let callers of ready() wait for that one.
        await this.indexing;
        return;
      }
      this._index = index;
      this.indexingRoot = undefined;
      // Apply edits that happened while indexing (the files may have been read before the change).
      await this.applyPending(index);
      this._state = { kind: 'ready' };
      this.changeEmitter.fire();
    })();
    this.indexing = run;
    const clear = (): void => {
      if (this.indexing === run) {
        this.indexing = undefined;
        this.indexingRoot = undefined;
        if (this.pending.size) void this.flush();
      }
    };
    run.then(clear, clear);
    return run;
  }

  private queue(file: string): void {
    // While (re)indexing, changes are kept and applied to the new index when it is ready.
    const root = this.indexingRoot ?? this._index?.root;
    if (!root) return;
    const base = path.basename(file);
    const isConfig = base === 'tsconfig.json' || base === 'jsconfig.json';
    if (file.endsWith('.json') && !isConfig) return;
    if (isIgnoredPath(root, file)) return;
    this.pending.add(file);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
  }

  /** Apply all queued file changes. Exposed for tests. */
  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const index = this._index;
    // Keep the queue while indexing: the index being built replaces the current one.
    if (!index || this.indexing || this.pending.size === 0) return;
    await this.applyPending(index);
    this.changeEmitter.fire();
  }

  private async applyPending(index: ProjectIndex): Promise<void> {
    const files = [...this.pending];
    this.pending.clear();
    for (const f of files) {
      await index.refreshFile(f);
    }
  }

  /** Update the index from an editor's (possibly unsaved) text. */
  updateFromDocument(doc: vscode.TextDocument): void {
    const index = this._index;
    if (!index || doc.uri.scheme !== 'file' || isIgnoredPath(index.root, doc.uri.fsPath)) return;
    index.setFile(doc.uri.fsPath, doc.getText());
    if (doc.isDirty) this.fromEditor.add(doc.uri.fsPath);
    this.changeEmitter.fire();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
  }
}
