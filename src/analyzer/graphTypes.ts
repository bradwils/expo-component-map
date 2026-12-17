/**
 * Types of the JSON graph produced by `buildGraph` (graph.ts). Kept in their
 * own module, free of Node imports, so the Map webview can share them.
 */
export type GraphNodeKind = 'route' | 'layout' | 'screen' | 'component' | 'external' | 'navigator' | 'element';
export type GraphEdgeKind = 'renders' | 'routeChild' | 'navigatorChild' | 'uses' | 'config' | 'opens';

export interface GraphNode {
  id: string;
  kind: GraphNodeKind;
  label: string;
  /** Absolute file path, when the node lives in a workspace file. */
  file?: string;
  /** 0-based position. */
  line?: number;
  col?: number;
  meta?: Record<string, string | number | boolean>;
}

export interface GraphEdge {
  from: string;
  to: string;
  kind: GraphEdgeKind;
  /** For `renders`: how many JSX elements in `from` render `to`. For `navigatorChild`: the JSX tag (e.g. `NativeTabs.Trigger`). */
  meta?: Record<string, string | number | boolean>;
}

export interface ProjectGraph {
  root: string;
  appDir?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}
