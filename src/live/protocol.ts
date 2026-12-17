/**
 * Messages exchanged by the Screen Inspector pieces. Plain JSON, no DOM or
 * Node types, so the in-page script, the extension and the webview can all
 * import it.
 *
 *   app page (inspector.js)  <-- WebSocket /__expo_map/ws -->  extension  <-- postMessage -->  panel webview
 */

/** A stack frame as V8/JSC print it, after parsing. Lines are 1-based. */
export interface RawFrame {
  methodName: string;
  /** URL (or `<anonymous>` for eval'd code without a sourceURL). */
  file: string;
  line: number;
  column: number;
}

/**
 * How a row relates to the user's code:
 * - `user`: a component defined in the workspace (Card, CategoryChip, a route screen...).
 * - `primitive`: a library component written directly in user JSX (`<Pressable>` inside CategoryChip).
 * - `library`: a library component rendered by other library code (internals).
 * - `host`: a DOM element (only shown with "show library").
 */
export type RowKind = 'user' | 'primitive' | 'library' | 'host';

/** One component in the stack of a hovered element, as the page reports it. */
export interface RawRow {
  /** Index into the page's last reported stack (for highlight requests). */
  id: number;
  name: string;
  kind: RowKind;
  /** React fiber tag (0 function, 1 class, 5 host, 11 forwardRef, 14/15 memo). */
  tag: number;
  /** Name of the component whose render created this element (React `_debugOwner`). */
  owner?: string;
  /** Where the JSX for this element was written (from React 19 `_debugStack`). */
  frame?: RawFrame;
  /** A JSX site inside this component's own render (to locate its definition). */
  defFrame?: RawFrame;
  /** Short props summary, e.g. `label="Coffee" selected=false onPress=ƒ`. */
  props?: string;
  /** Static text child, e.g. `Coffee` for `<Text>Coffee</Text>`. */
  text?: string;
  /** Flattened style prop (React Native style object), stringified values. */
  style?: Record<string, string>;
  /** Rendered size in CSS px. */
  box?: { w: number; h: number };
}

/** A source location resolved on the extension side. Lines/cols are 0-based like vscode.Position. */
export interface SourceLoc {
  file: string;
  line: number;
  col: number;
  /** Workspace-relative path for display. */
  rel: string;
}

/** A row after symbolication / static lookup, as the panel shows it. */
export interface ResolvedRow extends RawRow {
  /** Where this element is written in JSX (file:line). */
  usedAt?: SourceLoc;
  /** Where the component is defined (user components only). */
  definedIn?: SourceLoc;
  /** `style={...}` as written in the source at `usedAt`, e.g. `[styles.chip, {...}]`. */
  styleSource?: string;
  /** True for route screens / layouts (rendered by expo-router, defined under the app dir). */
  route?: boolean;
  /** How `usedAt` was found. */
  via?: 'symbolicated' | 'static';
}

export interface InspectorConfig {
  inspect: boolean;
  outline: boolean;
  showLibrary: boolean;
  /** Names of components defined in the workspace (from the static index). */
  userComponents: string[];
}

/** Extension -> page. */
export type ToPage =
  | ({ type: 'config' } & InspectorConfig)
  | { type: 'highlight'; id: number | null }
  | { type: 'navigate'; path: string };

/** Page -> extension. */
export type FromPage =
  | { type: 'hello'; href: string; title: string; userAgent: string }
  | { type: 'route'; href: string }
  | { type: 'stack'; reason: 'hover' | 'select'; seq: number; rows: RawRow[] }
  | { type: 'outline'; count: number; names: string[] }
  | { type: 'state'; inspect: boolean; outline: boolean }
  | { type: 'error'; message: string };

export const INSPECTOR_PATH = '/__expo_map/inspector.js';
export const WS_PATH = '/__expo_map/ws';
