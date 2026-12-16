/**
 * Public entry point of the analyzer. Everything here is pure Node and can be
 * used (and unit tested) without VS Code.
 */
export * from './model';
export { analyzeFile, nameFromFile } from './parser';
export { ModuleResolver, canonicalModule, splitPlatform, SOURCE_EXTENSIONS, PLATFORMS, type FsHost, type Resolution } from './resolver';
export { buildRouteTree, findAppDir, resolveRouteName } from './routes';
export {
  ProjectIndex,
  listSourceFiles,
  isIgnoredPath,
  isSourceFile,
  type ComponentEntry,
  type RenderNode,
} from './project';
export { buildGraph, type ProjectGraph, type GraphNode, type GraphEdge, type GraphNodeKind, type GraphEdgeKind } from './graph';
