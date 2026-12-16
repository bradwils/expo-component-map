/**
 * Module resolution, roughly mirroring what Metro + TypeScript do in an Expo app:
 *
 * - relative specifiers (`./Button`, `../ui`)
 * - tsconfig/jsconfig `compilerOptions.paths` (e.g. `@/*`) and `baseUrl`
 * - directory `index` files
 * - extensions .tsx / .ts / .jsx / .js
 * - React Native platform extensions (.ios / .android / .native / .web)
 *
 * Anything that does not resolve to a workspace source file is treated as an
 * external package; the full specifier (e.g. `expo-router/unstable-native-tabs`)
 * is used as the "package name".
 *
 * Pure Node: no `vscode` import. File-system access goes through `FsHost` so
 * the resolver can be backed by an in-memory set of known files.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

export const SOURCE_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js'];
export const PLATFORMS = ['ios', 'android', 'native', 'web'];

export interface FsHost {
  fileExists(file: string): boolean;
  readFile(file: string): string | undefined;
}

export const nodeFsHost: FsHost = {
  fileExists(file) {
    try {
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  },
  readFile(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
  },
};

export type Resolution = { kind: 'file'; file: string } | { kind: 'external'; package: string };

interface PathMapping {
  prefix: string;
  suffix: string;
  wildcard: boolean;
  targets: string[];
}

/** Splits `Button.ios.tsx` into `{ base: 'Button', platform: 'ios', ext: '.tsx' }`. */
export function splitPlatform(file: string): { stem: string; platform?: string; ext: string } {
  const ext = path.extname(file);
  const withoutExt = file.slice(0, file.length - ext.length);
  const m = /\.(ios|android|native|web)$/.exec(withoutExt);
  if (m) return { stem: withoutExt.slice(0, -m[0].length), platform: m[1], ext };
  return { stem: withoutExt, ext };
}

/** Canonical module id with platform suffix and extension removed: `/a/Button.ios.tsx` -> `/a/Button`. */
export function canonicalModule(file: string): string {
  return splitPlatform(file).stem;
}

export class ModuleResolver {
  private baseUrl: string | undefined;
  private mappings: PathMapping[] = [];
  private cache = new Map<string, Resolution>();

  readonly root: string;

  constructor(
    root: string,
    private readonly host: FsHost = nodeFsHost,
  ) {
    this.root = path.resolve(root);
    this.loadConfig();
  }

  /** Re-read tsconfig/jsconfig (call when it changes). Clears the cache. */
  loadConfig(): void {
    this.cache.clear();
    this.baseUrl = undefined;
    this.mappings = [];
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const file = path.join(this.root, name);
      if (this.host.fileExists(file)) {
        this.readConfig(file, new Set());
        break;
      }
    }
  }

  clearCache(): void {
    this.cache.clear();
  }

  private readConfig(file: string, seen: Set<string>): void {
    if (seen.has(file)) return;
    seen.add(file);
    const text = this.host.readFile(file);
    if (text === undefined) return;
    const parsed = ts.parseConfigFileTextToJson(file, text);
    const config = parsed.config as
      | { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } }
      | undefined;
    if (!config) return;
    const dir = path.dirname(file);

    // Follow only relative `extends` (e.g. "./tsconfig.base.json"). Package
    // configs such as "expo/tsconfig.base" only set compiler flags, not paths.
    const ext = Array.isArray(config.extends) ? config.extends : config.extends ? [config.extends] : [];
    for (const e of ext) {
      if (e.startsWith('.')) {
        const target = path.resolve(dir, e.endsWith('.json') ? e : `${e}.json`);
        this.readConfig(target, seen);
      }
    }

    const co = config.compilerOptions ?? {};
    if (co.baseUrl !== undefined) this.baseUrl = path.resolve(dir, co.baseUrl);
    if (co.paths) {
      const pathsBase = this.baseUrl ?? dir;
      // Later (child) configs override earlier ones.
      this.mappings = Object.entries(co.paths).map(([pattern, targets]) => {
        const star = pattern.indexOf('*');
        return {
          prefix: star >= 0 ? pattern.slice(0, star) : pattern,
          suffix: star >= 0 ? pattern.slice(star + 1) : '',
          wildcard: star >= 0,
          targets: targets.map((t) => path.resolve(pathsBase, t)),
        };
      });
      // Longest prefix first, like TypeScript.
      this.mappings.sort((a, b) => b.prefix.length - a.prefix.length);
    }
  }

  /** Resolve `specifier` as imported from `fromFile`. */
  resolve(fromFile: string, specifier: string): Resolution {
    const isRelative = specifier.startsWith('.') || path.isAbsolute(specifier);
    const cacheKey = isRelative ? `${path.dirname(fromFile)}\0${specifier}` : specifier;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;
    const result = this.resolveUncached(fromFile, specifier, isRelative);
    this.cache.set(cacheKey, result);
    return result;
  }

  private resolveUncached(fromFile: string, specifier: string, isRelative: boolean): Resolution {
    if (isRelative) {
      const file = this.resolveAsFileOrDir(path.resolve(path.dirname(fromFile), specifier));
      return file ? { kind: 'file', file } : { kind: 'external', package: specifier };
    }
    for (const m of this.mappings) {
      let captured: string | undefined;
      if (m.wildcard) {
        if (specifier.startsWith(m.prefix) && specifier.endsWith(m.suffix) && specifier.length >= m.prefix.length + m.suffix.length) {
          captured = specifier.slice(m.prefix.length, specifier.length - m.suffix.length);
        }
      } else if (specifier === m.prefix) {
        captured = '';
      }
      if (captured === undefined) continue;
      for (const target of m.targets) {
        const candidate = m.wildcard ? target.replace('*', captured) : target;
        const file = this.resolveAsFileOrDir(candidate);
        if (file) return { kind: 'file', file };
      }
    }
    if (this.baseUrl) {
      const file = this.resolveAsFileOrDir(path.join(this.baseUrl, specifier));
      if (file) return { kind: 'file', file };
    }
    return { kind: 'external', package: specifier };
  }

  /** Try `p` as a file (with source/platform extensions), then as a directory with an index file. */
  private resolveAsFileOrDir(p: string): string | undefined {
    if (SOURCE_EXTENSIONS.includes(path.extname(p)) && this.host.fileExists(p)) return p;
    return this.resolveWithExtensions(p) ?? this.resolveWithExtensions(path.join(p, 'index'));
  }

  /**
   * `p` has no extension. The un-suffixed file wins (it is what TypeScript
   * sees); otherwise the first platform variant in .ios/.android/.native/.web order.
   */
  private resolveWithExtensions(p: string): string | undefined {
    for (const ext of SOURCE_EXTENSIONS) {
      if (this.host.fileExists(p + ext)) return p + ext;
    }
    for (const platform of PLATFORMS) {
      for (const ext of SOURCE_EXTENSIONS) {
        const f = `${p}.${platform}${ext}`;
        if (this.host.fileExists(f)) return f;
      }
    }
    return undefined;
  }
}
