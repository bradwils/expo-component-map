/**
 * Turns the rows the page reports into source locations, on the extension
 * side (pure Node: no vscode import).
 *
 * 1. Symbolication: the JSX creation frames (bundle URL + line/col) are sent
 *    in one batch to Metro's `POST /symbolicate`, which maps them through the
 *    bundle source maps to `file:line` in the project. Results are cached.
 * 2. Static fallback: when a frame is missing or cannot be mapped, the static
 *    index finds the JSX by name (`<CategoryChip>` inside `CategoryRow`).
 * 3. The static index also supplies `style={…}` as written at that line.
 */
import * as http from 'http';
import * as path from 'path';
import type { ComponentDef, JsxUsage, ProjectIndex, PropValue } from '../analyzer';
import type { RawFrame, RawRow, ResolvedRow, SourceLoc } from './protocol';
import { isResolvable } from './stack';

/** A frame as Metro returns it: absolute file path, 1-based line, column as given. */
export interface SymbolicatedFrame {
  file: string;
  lineNumber: number;
  column: number;
}

export type PostJson = (url: string, body: unknown) => Promise<unknown>;

export const postJson: PostJson = (url, body) =>
  new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length }, timeout: 8000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('symbolicate timed out')));
    req.on('error', reject);
    req.end(data);
  });

/** Point a frame URL (seen by the page, e.g. the proxy origin) at the dev server. */
export function toTargetUrl(file: string, target: string): string {
  try {
    const u = new URL(file);
    const t = new URL(target);
    u.protocol = t.protocol;
    u.host = t.host;
    return u.toString();
  } catch {
    return file;
  }
}

const frameKey = (f: RawFrame): string => `${f.file}:${f.line}:${f.column}`;

/** Batched, cached client for Metro's /symbolicate endpoint. */
export class Symbolicator {
  private readonly cache = new Map<string, Promise<SymbolicatedFrame | undefined>>();

  constructor(
    private readonly target: string,
    private readonly post: PostJson = postJson,
  ) {}

  clear(): void {
    this.cache.clear();
  }

  async resolve(frames: (RawFrame | undefined)[]): Promise<(SymbolicatedFrame | undefined)[]> {
    const todo = new Map<string, RawFrame>();
    for (const f of frames) if (isResolvable(f) && !this.cache.has(frameKey(f))) todo.set(frameKey(f), f);
    if (todo.size) {
      const list = [...todo.values()];
      const batch = this.post(new URL('/symbolicate', this.target).toString(), {
        stack: list.map((f) => ({ file: toTargetUrl(f.file, this.target), lineNumber: f.line, column: f.column, methodName: f.methodName })),
      }).then(
        (r) => ((r as { stack?: SymbolicatedFrame[] })?.stack ?? []) as SymbolicatedFrame[],
        () => [] as SymbolicatedFrame[],
      );
      list.forEach((f, i) => {
        const p = batch.then((stack) => {
          const s = stack[i];
          // Metro echoes frames it cannot map (still a URL): treat as unresolved.
          return s && typeof s.file === 'string' && !/^https?:/.test(s.file) && s.lineNumber > 0 ? s : undefined;
        });
        this.cache.set(frameKey(f), p);
        // Do not cache failures forever (e.g. Metro was rebuilding).
        void p.then((v) => v ?? this.cache.delete(frameKey(f)));
      });
    }
    return Promise.all(frames.map((f) => (isResolvable(f) ? this.cache.get(frameKey(f))! : Promise.resolve(undefined))));
  }
}

// ---------------------------------------------------------------------------

export interface ResolveContext {
  symbolicator?: Symbolicator;
  index?: ProjectIndex;
  /** Workspace root, for relative paths. */
  root?: string;
}

const inNodeModules = (file: string): boolean => /[\\/]node_modules[\\/]/.test(file);

function loc(file: string, line0: number, col0: number, root?: string): SourceLoc {
  const rel = root && !path.relative(root, file).startsWith('..') ? path.relative(root, file) : file;
  return { file, line: Math.max(0, line0), col: Math.max(0, col0), rel: rel.split(path.sep).join('/') };
}

const lastSegment = (tag: string): string => tag.slice(tag.lastIndexOf('.') + 1);

function propText(v: PropValue | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'object') return v.expr;
  return JSON.stringify(v);
}

/** The JSX usage starting on `line0` in `file` whose tag matches `name` (or any on that line). */
function usageAt(index: ProjectIndex | undefined, file: string, line0: number, name: string): JsxUsage | undefined {
  const fa = index?.getFile(file);
  if (!fa) return undefined;
  const onLine = fa.jsx.filter((u) => u.pos.line === line0);
  return onLine.find((u) => u.tag === name || lastSegment(u.tag) === name) ?? onLine[0];
}

function defsNamed(index: ProjectIndex, name: string): ComponentDef[] {
  return index.allComponents().filter((c) => c.name === name);
}

/** Static guess for where `<name>` is written: JSX with that tag inside component `owner`. */
function staticUsage(index: ProjectIndex, name: string, owner: string | undefined): { file: string; usage: JsxUsage } | undefined {
  if (!owner) return undefined;
  for (const def of defsNamed(index, owner)) {
    const fa = index.getFile(def.file);
    const u = fa?.jsx.find((j) => j.enclosing === owner && (j.tag === name || lastSegment(j.tag) === name));
    if (u) return { file: def.file, usage: u };
  }
  return undefined;
}

export async function resolveRows(rows: RawRow[], ctx: ResolveContext): Promise<ResolvedRow[]> {
  const { index, root } = ctx;
  const frames = rows.flatMap((r) => [r.frame, r.defFrame]);
  const sym = ctx.symbolicator ? await ctx.symbolicator.resolve(frames) : frames.map(() => undefined);
  const appDir = index?.appDir();

  return rows.map((r, i): ResolvedRow => {
    const out: ResolvedRow = { ...r };
    const used = sym[i * 2];
    const def = sym[i * 2 + 1];

    if (used) {
      out.usedAt = loc(used.file, used.lineNumber - 1, used.column - 1, root);
      out.via = 'symbolicated';
    }

    if (r.kind === 'user') {
      let d: ComponentDef | undefined;
      if (def) {
        d = index?.findComponent(def.file, r.name) ?? index?.getFile(def.file)?.components[0];
        if (!d && inNodeModules(def.file)) out.kind = 'library'; // a package component that shares a user component's name
        out.definedIn = d ? loc(d.file, d.pos.line, d.pos.col, root) : loc(def.file, def.lineNumber - 1, 0, root);
      } else if (index) {
        const candidates = defsNamed(index, r.name);
        d = candidates.find((c) => !/\.(ios|android|native)\.[jt]sx?$/.test(c.file)) ?? candidates[0];
        if (d) out.definedIn = loc(d.file, d.pos.line, d.pos.col, root);
      }
      if (out.definedIn && appDir && out.definedIn.file.startsWith(appDir + path.sep) && (!out.usedAt || inNodeModules(out.usedAt.file))) {
        out.route = true;
      }
    }

    if ((!out.usedAt || (out.kind !== 'library' && inNodeModules(out.usedAt.file) && !out.route)) && index && r.kind !== 'library' && r.kind !== 'host') {
      const s = staticUsage(index, r.name, r.owner);
      if (s) {
        out.usedAt = loc(s.file, s.usage.pos.line, s.usage.pos.col, root);
        out.via = 'static';
      }
    }

    if (out.usedAt && !inNodeModules(out.usedAt.file)) {
      const u = usageAt(index, out.usedAt.file, out.usedAt.line, r.name);
      // Anonymous library components (expo-router's <Stack>, <NativeTabs>): use the tag as written.
      if (u && (r.name === 'Anonymous' || r.name === '')) out.name = u.tag;
      const style = propText(u?.props.style) ?? propText(u?.props.contentContainerStyle);
      if (style) out.styleSource = style;
    }
    return out;
  });
}
