/**
 * ProjectIndex: the cross-file view of a workspace.
 *
 * It owns one `FileAnalysis` per source file and derives, lazily and on
 * demand, everything that needs more than one file:
 *   - where each JSX tag comes from (local component / external package)
 *   - every usage site of every component
 *   - the Expo Router route tree and `_layout` navigator configuration
 *
 * Updating a file only re-parses that file; derived data is rebuilt lazily
 * (a cheap pass over already-parsed data) the next time a view asks for it.
 *
 * Pure Node: no `vscode` import.
 */
import { promises as fsp } from 'fs';
import * as path from 'path';
import { analyzeFile } from './parser';
import {
  componentKey,
  externalKey,
  type ComponentDef,
  type FileAnalysis,
  type ImportBinding,
  type JsxUsage,
  type LayoutInfo,
  type NavigatorConfigNode,
  type NavigatorKind,
  type Origin,
  type RouteNode,
  type UsageSite,
} from './model';
import { canonicalModule, ModuleResolver, nodeFsHost, SOURCE_EXTENSIONS, type FsHost } from './resolver';
import { buildRouteTree, findAppDir, resolveRouteName } from './routes';

/** Folder names skipped anywhere in the tree. */
export const ALWAYS_IGNORED_DIRS = new Set(['node_modules', '.expo', '.git', '.vscode-test', '.turbo', '.next']);
/** Folder names skipped only at the workspace root (native projects and build output). */
export const ROOT_IGNORED_DIRS = new Set(['ios', 'android', 'dist', 'build', 'web-build', 'coverage', 'out']);

export function isSourceFile(file: string): boolean {
  return SOURCE_EXTENSIONS.includes(path.extname(file)) && !file.endsWith('.d.ts');
}

/** True if `file` (absolute) is inside an ignored folder of `root`. */
export function isIgnoredPath(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  const parts = rel.split(path.sep);
  if (parts.length > 1 && ROOT_IGNORED_DIRS.has(parts[0])) return true;
  return parts.slice(0, -1).some((p) => ALWAYS_IGNORED_DIRS.has(p));
}

/** Recursively list workspace source files, skipping ignored folders. */
export async function listSourceFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: import('fs').Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(e.name)) continue;
        if (depth === 0 && ROOT_IGNORED_DIRS.has(e.name)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile() && isSourceFile(full)) {
        out.push(full);
      }
    }
  };
  await walk(root, 0);
  return out.sort();
}

/** A component (local or external) together with all of its usage sites. */
export interface ComponentEntry {
  key: string;
  origin: Origin;
  /** Set for local components. */
  def?: ComponentDef;
  usages: UsageSite[];
}

/** One element in a component's render tree (what its JSX renders). */
export interface RenderNode {
  file: string;
  usage: JsxUsage;
  origin: Origin;
  children: RenderNode[];
}

interface Derived {
  /** Usage sites keyed by origin key (platform variants merged, see `usageKeyFor`). */
  usages: Map<string, UsageSite[]>;
  /** Origin of every JSX usage: file -> index -> origin. */
  origins: Map<string, Origin[]>;
  externals: Map<string, ComponentEntry>;
}

type ExportTarget =
  | { kind: 'local'; file: string; name: string }
  | { kind: 'external'; package: string; name: string };

export class ProjectIndex {
  readonly resolver: ModuleResolver;
  /** Absolute workspace root. */
  readonly root: string;
  private readonly files = new Map<string, FileAnalysis>();
  private derived: Derived | undefined;
  private exportCache = new Map<string, ExportTarget | null>();
  private appDirCache: string | null | undefined;
  private routeTreeCache: RouteNode | null | undefined;
  private version = 0;

  constructor(root: string, host: FsHost = nodeFsHost) {
    this.root = path.resolve(root);
    this.resolver = new ModuleResolver(this.root, host);
  }

  /** Increments on every change; views can use it to detect staleness. */
  get changeCount(): number {
    return this.version;
  }

  // ---------------------------------------------------------------------------
  // Loading / updating
  // ---------------------------------------------------------------------------

  /**
   * Index the whole workspace. Yields to the event loop between batches so a
   * host process (the VS Code extension host) stays responsive.
   */
  async indexAll(onProgress?: (done: number, total: number) => void): Promise<void> {
    const list = await listSourceFiles(this.root);
    this.files.clear();
    const BATCH = 25;
    for (let i = 0; i < list.length; i += BATCH) {
      const batch = list.slice(i, i + BATCH);
      const texts = await Promise.all(batch.map((f) => fsp.readFile(f, 'utf8').catch(() => undefined)));
      batch.forEach((f, j) => {
        const t = texts[j];
        if (t !== undefined) this.files.set(f, analyzeFile(f, t));
      });
      onProgress?.(Math.min(i + BATCH, list.length), list.length);
      await new Promise<void>((r) => setImmediate(r));
    }
    this.resolver.loadConfig();
    this.invalidate(true);
  }

  /** Add or replace one file's analysis from its text. */
  setFile(file: string, text: string): void {
    const isNew = !this.files.has(file);
    this.files.set(file, analyzeFile(file, text));
    this.invalidate(isNew);
  }

  /** Re-read one file from disk (or drop it if it no longer exists). */
  async refreshFile(file: string): Promise<void> {
    if (path.basename(file) === 'tsconfig.json' || path.basename(file) === 'jsconfig.json') {
      this.resolver.loadConfig();
      this.invalidate(false);
      return;
    }
    if (!isSourceFile(file) || isIgnoredPath(this.root, file)) return;
    try {
      const text = await fsp.readFile(file, 'utf8');
      this.setFile(file, text);
    } catch {
      this.removeFile(file);
    }
  }

  removeFile(file: string): void {
    let removed = this.files.delete(file);
    // A deleted folder: drop everything under it.
    const prefix = file.endsWith(path.sep) ? file : file + path.sep;
    for (const f of [...this.files.keys()]) {
      if (f.startsWith(prefix)) {
        this.files.delete(f);
        removed = true;
      }
    }
    if (removed) this.invalidate(true);
  }

  private invalidate(fileSetChanged: boolean): void {
    this.version++;
    this.derived = undefined;
    this.exportCache.clear();
    this.routeTreeCache = undefined;
    if (fileSetChanged) {
      this.resolver.clearCache();
      this.appDirCache = undefined;
    }
  }

  // ---------------------------------------------------------------------------
  // Raw data access
  // ---------------------------------------------------------------------------

  get fileCount(): number {
    return this.files.size;
  }

  getFile(file: string): FileAnalysis | undefined {
    return this.files.get(file);
  }

  allFiles(): FileAnalysis[] {
    return [...this.files.values()];
  }

  /** Every component definition in the workspace, sorted by name. */
  allComponents(): ComponentDef[] {
    const out: ComponentDef[] = [];
    for (const fa of this.files.values()) out.push(...fa.components);
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
  }

  findComponent(file: string, name: string): ComponentDef | undefined {
    return this.files.get(file)?.components.find((c) => c.name === name);
  }

  // ---------------------------------------------------------------------------
  // Resolution
  // ---------------------------------------------------------------------------

  /** Where does the JSX tag of `usage` (in `file`) come from? */
  resolveUsage(file: string, usage: JsxUsage): Origin {
    const origins = this.ensureDerived().origins.get(file);
    return origins?.[usage.index] ?? this.computeOrigin(file, usage.tag);
  }

  /**
   * Resolve a tag/identifier (e.g. `NativeTabs.Trigger`, `Button`) as written in `file`.
   * Used by "Show Where Used" for identifiers that are not JSX tags.
   */
  resolveName(file: string, name: string): Origin {
    return this.computeOrigin(file, name);
  }

  private computeOrigin(file: string, tag: string): Origin {
    const parts = tag.split('.');
    const root = parts[0];
    const rest = parts.slice(1);
    if (parts.length === 1 && /^[a-z]/.test(root)) {
      return { kind: 'intrinsic', key: `intrinsic:${root}`, name: root };
    }
    const fa = this.files.get(file);
    const unknown: Origin = { kind: 'unknown', key: `unknown:${tag}`, name: tag };
    if (!fa) return unknown;

    const binding = fa.imports.find((b) => b.local === root && !b.typeOnly);
    if (!binding) {
      if (rest.length === 0 && fa.components.some((c) => c.name === root)) {
        return { kind: 'local', key: componentKey(file, root), file, name: root };
      }
      return unknown;
    }
    return this.resolveBinding(file, binding, rest) ?? unknown;
  }

  private resolveBinding(file: string, binding: ImportBinding, rest: string[]): Origin | undefined {
    const res = this.resolver.resolve(file, binding.source);
    if (res.kind === 'external') {
      let name: string;
      if (binding.kind === 'namespace') name = rest.length ? rest.join('.') : binding.local;
      else if (binding.kind === 'default') name = [binding.local, ...rest].join('.');
      else name = [binding.imported, ...rest].join('.');
      return { kind: 'external', key: externalKey(res.package, name), package: res.package, name };
    }
    let exportName = binding.imported;
    let remaining = rest;
    if (binding.kind === 'namespace') {
      if (!rest.length) return undefined;
      exportName = rest[0];
      remaining = rest.slice(1);
    }
    const target = this.findExport(res.file, exportName);
    if (!target) return undefined;
    if (target.kind === 'external') {
      const name = [target.name, ...remaining].join('.');
      return { kind: 'external', key: externalKey(target.package, name), package: target.package, name };
    }
    if (remaining.length) return undefined; // e.g. <Card.Header> on a local compound component
    return { kind: 'local', key: componentKey(target.file, target.name), file: target.file, name: target.name };
  }

  /** Follow exports (including barrel re-exports) of `file` to the real definition of `name`. */
  findExport(file: string, name: string, seen = new Set<string>()): ExportTarget | undefined {
    const cacheKey = `${file}\0${name}`;
    const cached = this.exportCache.get(cacheKey);
    if (cached !== undefined) return cached ?? undefined;
    if (seen.has(cacheKey)) return undefined;
    seen.add(cacheKey);
    const result = this.findExportUncached(file, name, seen);
    this.exportCache.set(cacheKey, result ?? null);
    return result;
  }

  private findExportUncached(file: string, name: string, seen: Set<string>): ExportTarget | undefined {
    const fa = this.files.get(file);
    if (!fa || name === '*') return undefined;

    const local = fa.exports.find((e) => e.exported === name);
    if (local) {
      if (fa.components.some((c) => c.name === local.local)) return { kind: 'local', file, name: local.local };
      const b = fa.imports.find((i) => i.local === local.local);
      if (b) return this.followImport(file, b);
      return undefined;
    }

    for (const re of fa.reExports) {
      if (re.kind !== 'named' || re.exported !== name) continue;
      const res = this.resolver.resolve(file, re.source);
      const imported = re.imported ?? name;
      if (res.kind === 'external') return { kind: 'external', package: res.package, name: imported === 'default' ? name : imported };
      return this.findExport(res.file, imported, seen);
    }

    if (name !== 'default') {
      for (const re of fa.reExports) {
        if (re.kind !== 'all') continue;
        const res = this.resolver.resolve(file, re.source);
        if (res.kind !== 'file') continue;
        const t = this.findExport(res.file, name, seen);
        if (t) return t;
      }
    }
    return undefined;
  }

  private followImport(file: string, b: ImportBinding): ExportTarget | undefined {
    const res = this.resolver.resolve(file, b.source);
    if (res.kind === 'external') {
      return { kind: 'external', package: res.package, name: b.kind === 'named' ? b.imported : b.local };
    }
    if (b.kind === 'namespace') return undefined;
    return this.findExport(res.file, b.imported);
  }

  // ---------------------------------------------------------------------------
  // Derived cross-file data
  // ---------------------------------------------------------------------------

  /** Platform variants share usages: `Button.ios.tsx#Button` and `Button.tsx#Button` -> `<dir>/Button#Button`. */
  private usageKeyFor(origin: Origin): string {
    return origin.kind === 'local' ? componentKey(canonicalModule(origin.file), origin.name) : origin.key;
  }

  private ensureDerived(): Derived {
    if (this.derived) return this.derived;
    const usages = new Map<string, UsageSite[]>();
    const origins = new Map<string, Origin[]>();
    const externals = new Map<string, ComponentEntry>();
    for (const fa of this.files.values()) {
      const list: Origin[] = [];
      for (const usage of fa.jsx) {
        const origin = this.computeOrigin(fa.file, usage.tag);
        list.push(origin);
        const site: UsageSite = { file: fa.file, usage, origin };
        const k = this.usageKeyFor(origin);
        let arr = usages.get(k);
        if (!arr) usages.set(k, (arr = []));
        arr.push(site);
        if (origin.kind === 'external') {
          let entry = externals.get(origin.key);
          if (!entry) externals.set(origin.key, (entry = { key: origin.key, origin, usages: [] }));
          entry.usages.push(site);
        }
      }
      origins.set(fa.file, list);
    }
    this.derived = { usages, origins, externals };
    return this.derived;
  }

  /** All usage sites of a local component (any platform variant). */
  usagesOfComponent(def: ComponentDef): UsageSite[] {
    return this.ensureDerived().usages.get(componentKey(canonicalModule(def.file), def.name)) ?? [];
  }

  /** All usage sites for an origin key (local key, external key, ...). */
  usagesOfKey(key: string): UsageSite[] {
    if (key.startsWith('ext:') || key.startsWith('intrinsic:') || key.startsWith('unknown:')) {
      return this.ensureDerived().usages.get(key) ?? [];
    }
    const hash = key.lastIndexOf('#');
    return this.ensureDerived().usages.get(componentKey(canonicalModule(key.slice(0, hash)), key.slice(hash + 1))) ?? [];
  }

  /** Every external (package) component used anywhere, sorted by name. */
  externalComponents(): ComponentEntry[] {
    return [...this.ensureDerived().externals.values()].sort(
      (a, b) => a.origin.name.localeCompare(b.origin.name) || a.key.localeCompare(b.key),
    );
  }

  /** Local components plus their usages. */
  localComponentEntries(): ComponentEntry[] {
    return this.allComponents().map((def) => ({
      key: componentKey(def.file, def.name),
      origin: { kind: 'local', key: componentKey(def.file, def.name), file: def.file, name: def.name },
      def,
      usages: this.usagesOfComponent(def),
    }));
  }

  /** Other definitions of the same component in platform-specific sibling files. */
  platformVariants(def: ComponentDef): ComponentDef[] {
    const canon = canonicalModule(def.file);
    const out: ComponentDef[] = [];
    for (const fa of this.files.values()) {
      if (fa.file === def.file || canonicalModule(fa.file) !== canon) continue;
      const c = fa.components.find((x) => x.name === def.name);
      if (c) out.push(c);
    }
    return out;
  }

  /** The JSX tree a component renders (top-level JSX nodes inside the component, with nesting). */
  renderTree(def: ComponentDef): RenderNode[] {
    const fa = this.files.get(def.file);
    if (!fa) return [];
    const mine = fa.jsx.filter((u) => u.enclosing === def.name);
    return this.buildTree(fa.file, mine, (u) => u.parent === -1 || fa.jsx[u.parent]?.enclosing !== def.name);
  }

  /** Children of a JSX usage, as a render tree. */
  jsxChildren(file: string, usage: JsxUsage): RenderNode[] {
    const fa = this.files.get(file);
    if (!fa) return [];
    const subtree: JsxUsage[] = [];
    const inSubtree = new Set<number>([usage.index]);
    for (const u of fa.jsx) {
      if (u.index > usage.index && inSubtree.has(u.parent)) {
        inSubtree.add(u.index);
        subtree.push(u);
      }
    }
    return this.buildTree(file, subtree, (u) => u.parent === usage.index);
  }

  private buildTree(file: string, usages: JsxUsage[], isRoot: (u: JsxUsage) => boolean): RenderNode[] {
    const nodes = new Map<number, RenderNode>();
    for (const u of usages) nodes.set(u.index, { file, usage: u, origin: this.resolveUsage(file, u), children: [] });
    const roots: RenderNode[] = [];
    for (const u of usages) {
      const n = nodes.get(u.index)!;
      const p = nodes.get(u.parent);
      if (!isRoot(u) && p) p.children.push(n);
      else roots.push(n);
    }
    return roots;
  }

  /** The component that `file` exports as default (what Expo Router renders for a route file). */
  defaultExportComponent(file: string): ComponentDef | undefined {
    const t = this.findExport(file, 'default');
    if (t?.kind === 'local') return this.findComponent(t.file, t.name);
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Expo Router
  // ---------------------------------------------------------------------------

  /** The Expo Router root folder (`app/` or `src/app/`), or undefined. */
  appDir(): string | undefined {
    if (this.appDirCache === undefined) {
      this.appDirCache = findAppDir(this.root, [...this.files.keys()]) ?? null;
    }
    return this.appDirCache ?? undefined;
  }

  routeTree(): RouteNode | undefined {
    if (this.routeTreeCache === undefined) {
      const dir = this.appDir();
      this.routeTreeCache = dir ? buildRouteTree(dir, [...this.files.keys()]) : null;
    }
    return this.routeTreeCache ?? undefined;
  }

  /**
   * Analyze a `_layout` file: which navigator it renders and the navigator's JSX configuration.
   *
   * The navigator is usually rendered directly in the layout, but it may also
   * live in a local component the layout renders (e.g. `<AppTabs />` from
   * `components/app-tabs.tsx`). We follow local components up to two levels deep.
   */
  layoutInfo(layoutFile: string): LayoutInfo {
    const info: LayoutInfo = { file: layoutFile, navigator: 'None', config: [] };
    const found = this.findNavigator(layoutFile, 0, new Set());
    if (!found) return info;
    const { file: navFile, index: navIndex, navigator } = found;
    const fa = this.files.get(navFile)!;
    const navUsage = fa.jsx[navIndex];
    info.navigator = navigator;
    info.navigatorFile = navFile;
    info.navigatorUsage = navUsage;
    info.navigatorOrigin = this.resolveUsage(navFile, navUsage);

    const routeDir = this.routeDirNode(path.dirname(layoutFile));
    const build = (parentIdx: number): NavigatorConfigNode[] =>
      fa.jsx
        .filter((u) => u.parent === parentIdx)
        .map((u) => {
          const node: NavigatorConfigNode = { file: navFile, usage: u, origin: this.resolveUsage(navFile, u), children: build(u.index) };
          const name = u.props.name;
          if (typeof name === 'string' && routeDir) {
            node.target = resolveRouteName(routeDir, name);
          }
          return node;
        });
    info.config = build(navIndex);
    return info;
  }

  private findNavigator(
    file: string,
    depth: number,
    seen: Set<string>,
  ): { file: string; index: number; navigator: NavigatorKind } | undefined {
    const fa = this.files.get(file);
    if (!fa || seen.has(file)) return undefined;
    seen.add(file);
    for (const u of fa.jsx) {
      const o = this.resolveUsage(file, u);
      if (o.kind === 'external' && o.package.startsWith('expo-router') && /^(Stack|Tabs|NativeTabs|Drawer|Slot)$/.test(o.name)) {
        return { file, index: u.index, navigator: o.name as NavigatorKind };
      }
    }
    // Follow local components rendered here (e.g. <AppTabs/>).
    if (depth < 2) {
      for (const u of fa.jsx) {
        const o = this.resolveUsage(file, u);
        if (o.kind === 'local' && o.file !== file) {
          const r = this.findNavigator(o.file, depth + 1, seen);
          if (r) return r;
        }
      }
    }
    if (depth === 0) {
      // Custom navigators, e.g. `const JsStack = withLayoutContext(...)`.
      const u = fa.jsx.find((x) => !x.tag.includes('.') && /(Stack|Tabs|Drawer|Navigator)$/.test(x.tag));
      if (u) return { file, index: u.index, navigator: 'Custom' };
    }
    return undefined;
  }

  /** Find the route-tree node for an absolute folder path. */
  routeDirNode(dir: string): RouteNode | undefined {
    const tree = this.routeTree();
    if (!tree) return undefined;
    const find = (n: RouteNode): RouteNode | undefined => {
      if (n.path === dir && (n.kind === 'directory' || n.kind === 'group')) return n;
      for (const c of n.children) {
        if (dir === c.path || dir.startsWith(c.path + path.sep)) {
          const r = find(c);
          if (r) return r;
        }
      }
      return undefined;
    };
    return find(tree);
  }
}
