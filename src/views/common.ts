/**
 * Helpers shared by the Routes and Components tree views.
 */
import * as path from 'path';
import * as vscode from 'vscode';
import type { JsxUsage, Origin, Pos, PropValue, ProjectIndex, RenderNode } from '../analyzer';

export const OPEN_COMMAND = 'expoMap.openLocation';

/** Command that opens `file` at a 0-based position when a tree item is clicked. */
export function openCommand(file: string, pos: Pos = { line: 0, col: 0 }): vscode.Command {
  return { title: 'Open', command: OPEN_COMMAND, arguments: [file, pos.line, pos.col] };
}

export function relPath(index: ProjectIndex, file: string): string {
  return path.relative(index.root, file);
}

function formatValue(v: PropValue): string {
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return `{${v}}`;
  return '{…}';
}

/** `name="index" sf="house" options={…}` — short, for tree item descriptions. */
export function formatProps(props: Record<string, PropValue>, max = 80): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(props)) {
    if (k === 'children') continue;
    if (k === '...') parts.push('{...}');
    else if (v === true) parts.push(k);
    else parts.push(`${k}=${formatValue(v)}`);
  }
  const s = parts.join(' ');
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Multi-line props listing for tooltips (shows full expression text). */
export function propsTooltip(props: Record<string, PropValue>): string {
  return Object.entries(props)
    .map(([k, v]) => `- \`${k}\`: \`${typeof v === 'object' ? v.expr : JSON.stringify(v)}\``)
    .join('\n');
}

/** Where a tag comes from, for descriptions: `expo-router/native-tabs`, `components/Card.tsx`, … */
export function originLabel(index: ProjectIndex, origin: Origin): string {
  switch (origin.kind) {
    case 'external':
      return origin.package;
    case 'local':
      return relPath(index, origin.file);
    case 'intrinsic':
      return 'host element';
    default:
      return 'unresolved';
  }
}

export function originIcon(origin: Origin): vscode.ThemeIcon {
  switch (origin.kind) {
    case 'external':
      return new vscode.ThemeIcon('package');
    case 'local':
      return new vscode.ThemeIcon('symbol-class');
    case 'intrinsic':
      return new vscode.ThemeIcon('symbol-misc');
    default:
      return new vscode.ThemeIcon('question');
  }
}

/** A short text such as `"Home"` for `<Label>Home</Label>`. */
export function textSuffix(usage: JsxUsage): string {
  return usage.text ? ` “${usage.text.length > 30 ? usage.text.slice(0, 29) + '…' : usage.text}”` : '';
}

/** Tree item for one JSX element in a render tree or navigator configuration. */
export function jsxTreeItem(
  index: ProjectIndex,
  file: string,
  usage: JsxUsage,
  origin: Origin,
  collapsible: boolean,
  extraDescription = '',
): vscode.TreeItem {
  // JSX written inside a prop (`options={{ headerRight: () => <Btn/> }}`) is labelled with the prop path.
  const item = new vscode.TreeItem(
    usage.viaProp !== undefined ? `${usage.viaProp} → <${usage.tag}>` : `<${usage.tag}>`,
    collapsible ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
  );
  const props = formatProps(usage.props);
  item.description = [props + textSuffix(usage), extraDescription, `· ${originLabel(index, origin)}`]
    .filter(Boolean)
    .join(' ');
  item.iconPath = originIcon(origin);
  item.command = openCommand(file, usage.pos);
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**\`<${usage.tag}>\`** — ${originLabel(index, origin)}\n\n`);
  md.appendMarkdown(`${relPath(index, file)}:${usage.pos.line + 1}${usage.enclosing ? ` (inside \`${usage.enclosing}\`)` : ''}\n\n`);
  if (Object.keys(usage.props).length) md.appendMarkdown(propsTooltip(usage.props));
  if (usage.text) md.appendMarkdown(`\n\ntext: “${usage.text}”`);
  item.tooltip = md;
  item.contextValue = `jsx.${origin.kind}`;
  return item;
}

/** Stable-ish id fragment for a JSX usage. */
export function usageId(file: string, usage: JsxUsage): string {
  return `${file}@${usage.index}`;
}

export type { RenderNode };
