/**
 * Data model for Expo Component Map.
 *
 * Everything the analyzer produces is described here, in one place, so that
 * the VS Code views (and later features such as a live render tree or a
 * graph webview) can share the same vocabulary.
 *
 * All types are plain JSON-serializable data: no class instances, no
 * TypeScript compiler nodes. Positions are 0-based (line and column), which
 * matches both the TypeScript compiler API and `vscode.Position`.
 */

/** A 0-based line/column location inside a file. */
export interface Pos {
  line: number;
  col: number;
}

/** A simple literal prop value, or a marker for anything more complex. */
export type PropValue =
  | string
  | number
  | boolean
  /** Not a simple literal. `text` is the (truncated) source text, for tooltips. */
  | { expr: string };

// ---------------------------------------------------------------------------
// Per-file facts (produced by parser.ts, purely syntactic)
// ---------------------------------------------------------------------------

/** One binding introduced by an `import` statement. */
export interface ImportBinding {
  /** Name used inside this file (`B` in `import { A as B }`). */
  local: string;
  /** Name exported by the source module: an identifier, `default`, or `*` for namespace imports. */
  imported: string;
  /** Module specifier exactly as written, e.g. `./Button` or `expo-router/unstable-native-tabs`. */
  source: string;
  kind: 'default' | 'named' | 'namespace';
  typeOnly: boolean;
  pos: Pos;
}

/** `export * from './x'` (kind `all`) or `export { a as b } from './x'` (kind `named`). */
export interface ReExport {
  kind: 'all' | 'named';
  source: string;
  /** Name exported by this file (`b`). Undefined for `export *`. */
  exported?: string;
  /** Name taken from the source module (`a`, may be `default`). Undefined for `export *`. */
  imported?: string;
  pos: Pos;
}

/** Maps a name this file exports to the local binding that backs it. */
export interface LocalExport {
  /** Public name; `default` for the default export. */
  exported: string;
  /** Local identifier (may be an import binding, which is then followed). */
  local: string;
  pos: Pos;
}

/**
 * How a component is wrapped: `memo`, `forwardRef`, `memo(forwardRef)`, `class`,
 * or the name of any other higher-order component (`observer`, `withAuth`,
 * `styled`, nested as `observer(withAuth)`).
 */
export type ComponentWrapper = 'memo' | 'forwardRef' | 'memo(forwardRef)' | 'class' | (string & {});

/** A React component defined in a file. */
export interface ComponentDef {
  /** Local name. Anonymous default exports get a name derived from the file name. */
  name: string;
  /** Absolute file path. */
  file: string;
  pos: Pos;
  kind: 'function' | 'arrow' | 'class';
  wrapper?: ComponentWrapper;
  /** True when there was no identifier and `name` was synthesized from the file name. */
  anonymous?: boolean;
  /**
   * Unique-within-file id, set only when it differs from `name`: nested
   * components that share a name with another component in the same file
   * (e.g. an `Item` inside both `ListA` and `ListB`) get `Item@<line>:<col>`
   * (1-based). Use `componentId(def)` to read it.
   */
  id?: string;
  /** For components defined inside another component: that component's id. */
  scope?: string;
}

/** Unique-within-file id of a component (its name unless disambiguated, see `ComponentDef.id`). */
export function componentId(def: Pick<ComponentDef, 'name' | 'id'>): string {
  return def.id ?? def.name;
}

/** One JSX element (`<Foo …>` or `<Foo … />`) occurring in a file. */
export interface JsxUsage {
  /** Index of this usage in `FileAnalysis.jsx`. */
  index: number;
  /** Full tag name including member access, e.g. `NativeTabs.Trigger`. */
  tag: string;
  /** Start position of the tag name. */
  pos: Pos;
  /** Index (in the same file) of the enclosing JSX element, or -1. */
  parent: number;
  /** Name of the component definition this JSX is inside, if any. */
  enclosing?: string;
  /** Id of that component when it differs from its name (see `ComponentDef.id`). */
  enclosingId?: string;
  /**
   * Set when this element is written inside a prop of its parent element rather
   * than as a child, e.g. `options.headerRight` for
   * `<Stack.Screen options={{ headerRight: () => <Btn /> }} />`.
   */
  viaProp?: string;
  /** Literal-ish props. Spread props appear under the key `...`. */
  props: Record<string, PropValue>;
  /** Trimmed static text children, e.g. `Home` for `<Label>Home</Label>`. */
  text?: string;
}

/** A PascalCase identifier (or member expression) used as a JSX attribute value: `component={X}`. */
export interface ComponentReference {
  /** Identifier text, e.g. `Sep` or `UI.Header`. */
  name: string;
  /** Attribute name, e.g. `ItemSeparatorComponent`. */
  prop: string;
  pos: Pos;
  /** Index (in `FileAnalysis.jsx`) of the element carrying the attribute. */
  element: number;
  enclosing?: string;
  enclosingId?: string;
}

/** Id of the component a JSX usage (or reference) is inside, if any. */
export function enclosingIdOf(u: { enclosing?: string; enclosingId?: string }): string | undefined {
  return u.enclosingId ?? u.enclosing;
}

export interface FileAnalysis {
  /** Absolute file path. */
  file: string;
  imports: ImportBinding[];
  reExports: ReExport[];
  exports: LocalExport[];
  components: ComponentDef[];
  jsx: JsxUsage[];
  /** Components passed by reference as a prop value, e.g. `ItemSeparatorComponent={Sep}`. */
  references?: ComponentReference[];
  /** Syntax errors reported by the parser (the file is still analyzed best-effort). */
  parseErrors: number;
}

// ---------------------------------------------------------------------------
// Cross-file facts (produced by ProjectIndex)
// ---------------------------------------------------------------------------

/**
 * Where a JSX tag comes from.
 *
 * - `local`: a component defined in the workspace (`key` = component key).
 * - `external`: imported from a package (`package` is the full specifier).
 * - `intrinsic`: lower-case tag such as `<div>` (rare in React Native).
 * - `unknown`: an identifier we could not trace to a component definition
 *   (props, variables, local non-component values, unresolvable imports...).
 */
export type Origin =
  | { kind: 'local'; key: string; file: string; name: string }
  | { kind: 'external'; key: string; package: string; name: string }
  | { kind: 'intrinsic'; key: string; name: string }
  | { kind: 'unknown'; key: string; name: string };

/** A JSX usage plus the file it lives in and where it resolves to. */
export interface UsageSite {
  file: string;
  /**
   * The JSX element. For `kind: 'reference'` this is a synthetic usage with
   * `index: -1`, `tag` = the referenced name, `parent` = the element carrying the prop.
   */
  usage: JsxUsage;
  origin: Origin;
  /** `jsx` (default when absent): `<X/>`. `reference`: passed as a prop value, e.g. `component={X}`. */
  kind?: 'jsx' | 'reference';
  /** For references: the prop name, e.g. `ItemSeparatorComponent`. */
  prop?: string;
}

/** Key for a local component: `<absolute file>#<name>`. */
export function componentKey(file: string, name: string): string {
  return `${file}#${name}`;
}

/** Key for an external component: `ext:<package>#<name>`, e.g. `ext:expo-router/unstable-native-tabs#NativeTabs.Trigger`. */
export function externalKey(pkg: string, name: string): string {
  return `ext:${pkg}#${name}`;
}

// ---------------------------------------------------------------------------
// Expo Router routes (produced by routes.ts)
// ---------------------------------------------------------------------------

export type RouteNodeKind =
  /** A folder (plain segment). */
  | 'directory'
  /** A `(group)` folder: organizes routes without adding a URL segment. */
  | 'group'
  /** `_layout` file. */
  | 'layout'
  /** A normal screen file (incl. `index` and dynamic segments). */
  | 'screen'
  /** `+not-found`. */
  | 'notFound'
  /** `+html` (web-only root HTML). */
  | 'html'
  /** `name+api.ts` API route. */
  | 'api'
  /** Other `+special` files (`+native-intent`, `+middleware`, ...). */
  | 'special';

export interface RouteNode {
  kind: RouteNodeKind;
  /** File or folder name without extension/platform suffix (e.g. `[id]`, `(tabs)`, `_layout`). */
  segment: string;
  /** Absolute path of the file or folder. */
  path: string;
  /** URL-ish path for display, e.g. `/profile/[id]` (groups omitted). */
  url: string;
  dynamic?: 'single' | 'catchAll';
  /** Platform-specific variants of this route file (`.ios`, `.android`, `.native`, `.web`). */
  platforms?: { platform: string; file: string }[];
  children: RouteNode[];
}

/** Expo Router navigators we recognise in `_layout` files. */
export type NavigatorKind = 'Stack' | 'Tabs' | 'NativeTabs' | 'Drawer' | 'Slot' | 'Custom' | 'None';

/** A JSX element inside a navigator, e.g. `NativeTabs.Trigger name="index"`. */
export interface NavigatorConfigNode {
  /** File containing this JSX (the layout, or the component that renders the navigator). */
  file: string;
  usage: JsxUsage;
  origin: Origin;
  /** For screen-like elements with a `name` prop: the route file it points to, if resolvable. */
  target?: string;
  children: NavigatorConfigNode[];
}

export interface LayoutInfo {
  file: string;
  navigator: NavigatorKind;
  /** File that renders the navigator: the layout itself or a local component it renders. */
  navigatorFile?: string;
  /** The navigator JSX element itself (`<NativeTabs>`), if any. */
  navigatorUsage?: JsxUsage;
  navigatorOrigin?: Origin;
  /** Direct JSX children of the navigator element. */
  config: NavigatorConfigNode[];
}
