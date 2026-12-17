/**
 * Per-file syntactic analysis using the TypeScript compiler API.
 *
 * We only ever call `ts.createSourceFile` (a pure parser). There is no
 * Program and no type checker, which keeps analysis fast (~1 ms per file)
 * and lets us re-analyze a single file whenever it changes.
 */
import * as path from 'path';
import * as ts from 'typescript';
import { componentId } from './model';
import type {
  ComponentDef,
  ComponentReference,
  ComponentWrapper,
  FileAnalysis,
  ImportBinding,
  JsxUsage,
  LocalExport,
  Pos,
  PropValue,
  ReExport,
} from './model';

const MAX_EXPR_TEXT = 80;

function scriptKindFor(file: string): ts.ScriptKind {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case '.tsx':
      return ts.ScriptKind.TSX;
    case '.ts':
    case '.mts':
    case '.cts':
      return ts.ScriptKind.TS;
    case '.jsx':
      return ts.ScriptKind.JSX;
    default:
      // Plain .js files in React Native projects very often contain JSX.
      return ts.ScriptKind.JSX;
  }
}

function isPascalCase(name: string): boolean {
  return /^[A-Z]/.test(name);
}

/** `Foo` from `components/Foo.tsx`, `ProfileId` from `app/profile/[id].tsx`, `Index` from `index.tsx`. */
export function nameFromFile(file: string): string {
  let base = path.basename(file).replace(/\.[^.]+$/, '');
  base = base.replace(/\.(ios|android|native|web)$/, '');
  const words = base.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const pascal = words.map((w) => w[0].toUpperCase() + w.slice(1)).join('');
  return pascal || 'Component';
}

/** Calls that take a component-like first argument but do not return a component. */
const NOT_WRAPPERS = /^(use[A-Z]\w*|createContext|lazy|require)$/;

function stripParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur)) {
    cur = cur.expression;
  }
  return cur;
}

/** `memo` for `memo(x)` / `React.memo(x)`, `connect` for `connect(mapState)(x)`. */
function calleeName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  if (ts.isCallExpression(callee)) return calleeName(callee.expression);
  return undefined;
}

/** Can `expr` be the component argument of a higher-order component call? */
function isComponentArg(expr: ts.Expression): boolean {
  const e = stripParens(expr);
  if (ts.isIdentifier(e)) return isPascalCase(e.text);
  if (ts.isPropertyAccessExpression(e)) return isPascalCase(e.name.text);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return containsJsx(e);
  if (ts.isClassExpression(e)) return true;
  if (ts.isCallExpression(e)) return unwrapComponentCall(e)?.wrapper !== undefined;
  return false;
}

/**
 * Recognises component wrappers: `memo(x)`, `React.forwardRef(x)`, and any
 * higher-order component call whose first argument is a PascalCase identifier
 * or a function containing JSX (`observer(() => <View/>)`, `withAuth(Screen)`,
 * `styled(View)`, `connect(map)(Screen)`), including nesting of them.
 */
function unwrapComponentCall(
  expr: ts.Expression,
): { inner: ts.Expression; wrapper?: ComponentWrapper } | undefined {
  const wrappers: string[] = [];
  let cur: ts.Expression = expr;
  for (;;) {
    cur = stripParens(cur);
    // styled(View)`...`
    if (ts.isTaggedTemplateExpression(cur) && ts.isCallExpression(cur.tag)) {
      cur = cur.tag;
      continue;
    }
    if (ts.isCallExpression(cur) && cur.arguments.length > 0) {
      const name = calleeName(cur.expression);
      if (
        name === 'memo' ||
        name === 'forwardRef' ||
        (name !== undefined && !NOT_WRAPPERS.test(name) && isComponentArg(cur.arguments[0]))
      ) {
        wrappers.push(name);
        cur = cur.arguments[0];
        continue;
      }
      return undefined;
    }
    break;
  }
  if (wrappers.length === 0) {
    return { inner: cur };
  }
  // ['memo', 'forwardRef'] -> 'memo(forwardRef)'
  const wrapper: ComponentWrapper = wrappers.reduceRight((acc, w) => (acc ? `${w}(${acc})` : w), '');
  return { inner: cur, wrapper };
}

function containsJsx(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function tagNameText(tag: ts.JsxTagNameExpression): string {
  if (ts.isIdentifier(tag)) return tag.text;
  if (ts.isPropertyAccessExpression(tag)) {
    return `${tagNameText(tag.expression as ts.JsxTagNameExpression)}.${tag.name.text}`;
  }
  if (tag.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isJsxNamespacedName(tag)) return `${tag.namespace.text}:${tag.name.text}`;
  return (tag as ts.Node).getText();
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === kind);
}

/**
 * Parse and analyze one file. `text` is the file content; `file` should be an
 * absolute path (it is copied into every result for convenience).
 */
export function analyzeFile(file: string, text: string): FileAnalysis {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));

  const pos = (node: ts.Node): Pos => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { line: lc.line, col: lc.character };
  };

  const imports: ImportBinding[] = [];
  const reExports: ReExport[] = [];
  const exports: LocalExport[] = [];
  const components: ComponentDef[] = [];
  const jsx: JsxUsage[] = [];

  const references: ComponentReference[] = [];

  /** Maps a component-defining AST node to its index in `components`, so the JSX walk knows its enclosing component. */
  const componentNodes = new Map<ts.Node, number>();
  /** For components found during the JSX walk (nested ones): the index of the component they are defined in. */
  const nestedIn = new Map<number, number | undefined>();
  /** Enclosing component index of each JSX usage / reference (resolved to names and ids at the end). */
  const jsxEnclosing: (number | undefined)[] = [];
  const refEnclosing: (number | undefined)[] = [];

  const addComponent = (
    node: ts.Node,
    nameNode: ts.Node,
    name: string,
    kind: ComponentDef['kind'],
    wrapper?: ComponentWrapper,
    anonymous?: boolean,
  ): number => {
    components.push({ name, file, pos: pos(nameNode), kind, wrapper, anonymous: anonymous || undefined });
    componentNodes.set(node, components.length - 1);
    return components.length - 1;
  };

  const isClassComponent = (node: ts.ClassLikeDeclaration): boolean =>
    !!node.heritageClauses?.some((h) =>
      h.types.some((t) => /(^|\.)(Pure)?Component$/.test(t.expression.getText(sf))),
    );

  /** Inspect `const X = <expr>` and register X as a component if it looks like one. */
  const considerVariable = (decl: ts.VariableDeclaration): number | undefined => {
    if (!ts.isIdentifier(decl.name) || !decl.initializer) return undefined;
    const name = decl.name.text;
    if (!isPascalCase(name)) return undefined;
    const unwrapped = unwrapComponentCall(decl.initializer);
    if (!unwrapped) return undefined;
    const { inner, wrapper } = unwrapped;
    if (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner)) {
      if (wrapper || containsJsx(inner)) {
        return addComponent(inner, decl.name, name, 'arrow', wrapper);
      }
    } else if (ts.isClassExpression(inner) && isClassComponent(inner)) {
      return addComponent(inner, decl.name, name, 'class', 'class');
    } else if (wrapper && (ts.isIdentifier(inner) || ts.isPropertyAccessExpression(inner))) {
      // const Fancy = memo(Plain) / styled(View): a wrapped alias. Record it as its own component.
      return addComponent(decl, decl.name, name, 'arrow', wrapper);
    }
    return undefined;
  };

  // ---- Pass 1: top-level statements (imports, exports, component definitions)
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
      const source = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (!clause) continue; // side-effect import
      const typeOnly = clause.isTypeOnly;
      if (clause.name) {
        imports.push({ local: clause.name.text, imported: 'default', source, kind: 'default', typeOnly, pos: pos(clause.name) });
      }
      const nb = clause.namedBindings;
      if (nb && ts.isNamespaceImport(nb)) {
        imports.push({ local: nb.name.text, imported: '*', source, kind: 'namespace', typeOnly, pos: pos(nb.name) });
      } else if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          imports.push({
            local: el.name.text,
            imported: (el.propertyName ?? el.name).text,
            source,
            kind: 'named',
            typeOnly: typeOnly || el.isTypeOnly,
            pos: pos(el.name),
          });
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      const source = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : undefined;
      if (!stmt.exportClause) {
        if (source) reExports.push({ kind: 'all', source, pos: pos(stmt) });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const exported = el.name.text;
          const local = (el.propertyName ?? el.name).text;
          if (source) {
            reExports.push({ kind: 'named', source, exported, imported: local, pos: pos(el) });
          } else {
            exports.push({ exported, local, pos: pos(el) });
          }
        }
      } else if (ts.isNamespaceExport(stmt.exportClause) && source) {
        // export * as ns from './x' — treat as a named re-export of the namespace.
        reExports.push({ kind: 'named', source, exported: stmt.exportClause.name.text, imported: '*', pos: pos(stmt) });
      }
      continue;
    }

    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      // export default <expr>
      const unwrapped = unwrapComponentCall(stmt.expression);
      const inner = unwrapped?.inner;
      if (inner && ts.isIdentifier(inner) && !unwrapped?.wrapper) {
        exports.push({ exported: 'default', local: inner.text, pos: pos(stmt) });
      } else if (inner && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner) || ts.isIdentifier(inner))) {
        // export default memo(Foo) / export default () => <View/>
        const name =
          inner && ts.isFunctionExpression(inner) && inner.name ? inner.name.text : nameFromFile(file);
        if (ts.isIdentifier(inner)) {
          // export default memo(Foo): the default export is the wrapped Foo.
          exports.push({ exported: 'default', local: inner.text, pos: pos(stmt) });
        } else {
          addComponent(inner, stmt, name, 'arrow', unwrapped?.wrapper, !(ts.isFunctionExpression(inner) && inner.name));
          exports.push({ exported: 'default', local: name, pos: pos(stmt) });
        }
      } else if (inner && ts.isClassExpression(inner) && isClassComponent(inner)) {
        const name = inner.name?.text ?? nameFromFile(file);
        addComponent(inner, stmt, name, 'class', 'class', !inner.name);
        exports.push({ exported: 'default', local: name, pos: pos(stmt) });
      }
      continue;
    }

    const isExported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? nameFromFile(file) : undefined);
      if (!name) continue;
      const looksLikeComponent =
        stmt.body && (isPascalCase(name) || isDefault) && containsJsx(stmt.body);
      // Default-exported route screens sometimes return `null` / a Redirect only; still count PascalCase defaults.
      if (looksLikeComponent || (isDefault && stmt.body && isPascalCase(name))) {
        addComponent(stmt, stmt.name ?? stmt, name, 'function', undefined, !stmt.name);
      }
      if (isExported) exports.push({ exported: isDefault ? 'default' : name, local: name, pos: pos(stmt.name ?? stmt) });
      continue;
    }

    if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? nameFromFile(file) : undefined);
      if (!name) continue;
      if (isClassComponent(stmt)) addComponent(stmt, stmt.name ?? stmt, name, 'class', 'class', !stmt.name);
      if (isExported) exports.push({ exported: isDefault ? 'default' : name, local: name, pos: pos(stmt.name ?? stmt) });
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        considerVariable(decl);
        if (isExported && ts.isIdentifier(decl.name)) {
          exports.push({ exported: decl.name.text, local: decl.name.text, pos: pos(decl.name) });
        }
      }
      continue;
    }
  }

  // ---- Pass 2: walk the whole tree for JSX elements (and nested component definitions).
  const propValue = (init: ts.JsxAttributeValue | undefined): PropValue => {
    if (!init) return true; // <Foo disabled />
    if (ts.isStringLiteral(init)) return init.text;
    if (ts.isJsxExpression(init)) {
      const e = init.expression;
      if (!e) return { expr: '' };
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
      if (ts.isNumericLiteral(e)) return Number(e.text);
      if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
      if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
        return -Number(e.operand.text);
      }
      let t = e.getText(sf).replace(/\s+/g, ' ');
      if (t.length > MAX_EXPR_TEXT) t = t.slice(0, MAX_EXPR_TEXT - 1) + '…';
      return { expr: t };
    }
    let t = init.getText(sf).replace(/\s+/g, ' ');
    if (t.length > MAX_EXPR_TEXT) t = t.slice(0, MAX_EXPR_TEXT - 1) + '…';
    return { expr: t };
  };

  // `Fragment` / `React.Fragment` from react are treated like `<>`: not recorded.
  const reactNamespaces = new Set(['React']);
  const reactFragments = new Set<string>();
  for (const b of imports) {
    if (b.source !== 'react') continue;
    if (b.kind !== 'named') reactNamespaces.add(b.local);
    else if (b.imported === 'Fragment') reactFragments.add(b.local);
  }
  const isReactFragment = (tag: string): boolean => {
    const dot = tag.indexOf('.');
    if (dot < 0) return reactFragments.has(tag);
    return tag.slice(dot + 1) === 'Fragment' && reactNamespaces.has(tag.slice(0, dot));
  };

  const recordElement = (
    opening: ts.JsxOpeningElement | ts.JsxSelfClosingElement,
    parent: number,
    enclosing: number | undefined,
    element: ts.JsxElement | undefined,
    viaProp: string | undefined,
  ): number => {
    const props: Record<string, PropValue> = {};
    for (const attr of opening.attributes.properties) {
      if (ts.isJsxAttribute(attr)) {
        const key = ts.isIdentifier(attr.name) ? attr.name.text : attr.name.getText(sf);
        props[key] = propValue(attr.initializer);
      } else if (ts.isJsxSpreadAttribute(attr)) {
        props['...'] = { expr: attr.expression.getText(sf).slice(0, MAX_EXPR_TEXT) };
      }
    }
    let text: string | undefined;
    if (element) {
      const parts = element.children
        .filter((c): c is ts.JsxText => ts.isJsxText(c))
        .map((c) => c.text.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      if (parts.length) text = parts.join(' ');
    }
    const usage: JsxUsage = {
      index: jsx.length,
      tag: tagNameText(opening.tagName),
      pos: pos(opening.tagName),
      parent,
      enclosing: enclosing !== undefined ? components[enclosing].name : undefined,
      props,
      text,
    };
    if (viaProp !== undefined) usage.viaProp = viaProp;
    jsx.push(usage);
    jsxEnclosing.push(enclosing);
    return usage.index;
  };

  /** `X` or `UI.Header` (last segment PascalCase) as an attribute value: a component passed by reference. */
  const referenceName = (e: ts.Expression): string | undefined => {
    if (ts.isIdentifier(e)) return isPascalCase(e.text) ? e.text : undefined;
    if (ts.isPropertyAccessExpression(e) && isPascalCase(e.name.text)) {
      let root: ts.Expression = e;
      while (ts.isPropertyAccessExpression(root)) root = root.expression;
      return ts.isIdentifier(root) ? e.getText(sf) : undefined;
    }
    return undefined;
  };

  const propKey = (name: ts.Node): string | undefined =>
    ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : undefined;

  /**
   * `propPath` is set while walking inside a JSX attribute value: it is the
   * attribute name plus any object keys on the way (`options.headerRight`).
   */
  const walk = (node: ts.Node, parent: number, enclosing: number | undefined, propPath?: string): void => {
    // Nested component definitions (e.g. `function Row()` inside a module or a component).
    if (!componentNodes.has(node)) {
      let added: number | undefined;
      if (ts.isFunctionDeclaration(node) && node.name && isPascalCase(node.name.text) && node.body && containsJsx(node.body)) {
        added = addComponent(node, node.name, node.name.text, 'function');
      } else if (ts.isVariableDeclaration(node) && node.parent?.parent?.parent !== sf) {
        added = considerVariable(node);
      }
      if (added !== undefined) nestedIn.set(added, enclosing);
    }
    const compIdx = componentNodes.get(node);
    if (compIdx !== undefined) {
      enclosing = compIdx;
      parent = -1; // a nested component starts its own render tree
      propPath = undefined;
    }

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const children = ts.isJsxElement(node) ? node.children : undefined;
      if (isReactFragment(tagNameText(opening.tagName))) {
        children?.forEach((child) => walk(child, parent, enclosing, propPath));
        return;
      }
      const idx = recordElement(opening, parent, enclosing, ts.isJsxElement(node) ? node : undefined, propPath);
      // attributes may contain JSX too (e.g. tabBarIcon={() => <Icon/>})
      ts.forEachChild(opening, (c) => walk(c, idx, enclosing));
      children?.forEach((child) => walk(child, idx, enclosing));
      return;
    }
    if (ts.isJsxAttribute(node)) {
      const prop = ts.isIdentifier(node.name) ? node.name.text : node.name.getText(sf);
      const init = node.initializer;
      const value = init && ts.isJsxExpression(init) && init.expression ? stripParens(init.expression) : undefined;
      const ref = value && referenceName(value);
      if (ref) {
        references.push({ name: ref, prop, pos: pos(value), element: parent, enclosing: enclosing !== undefined ? components[enclosing].name : undefined });
        refEnclosing.push(enclosing);
      }
      if (init) walk(init, parent, enclosing, prop);
      return;
    }
    if (
      propPath !== undefined &&
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node))
    ) {
      const key = propKey(node.name);
      const sub = key !== undefined ? `${propPath}.${key}` : propPath;
      ts.forEachChild(node, (c) => walk(c, parent, enclosing, sub));
      return;
    }
    ts.forEachChild(node, (c) => walk(c, parent, enclosing, propPath));
  };
  walk(sf, -1, undefined);

  // Same-named nested components (an `Item` inside both `ListA` and `ListB`)
  // get a position-based id so their usages and render trees stay apart.
  const nameCount = new Map<string, number>();
  for (const c of components) nameCount.set(c.name, (nameCount.get(c.name) ?? 0) + 1);
  components.forEach((c, i) => {
    if (nestedIn.has(i) && (nameCount.get(c.name) ?? 0) > 1) c.id = `${c.name}@${c.pos.line + 1}:${c.pos.col + 1}`;
  });
  for (const [i, outer] of nestedIn) {
    if (outer !== undefined) components[i].scope = componentId(components[outer]);
  }
  const setEnclosingId = (u: { enclosingId?: string }, enc: number | undefined): void => {
    const id = enc !== undefined ? components[enc].id : undefined;
    if (id !== undefined) u.enclosingId = id;
  };
  jsx.forEach((u, i) => setEnclosingId(u, jsxEnclosing[i]));
  references.forEach((r, i) => setEnclosingId(r, refEnclosing[i]));

  const parseErrors = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics?.length ?? 0;

  return { file, imports, reExports, exports, components, jsx, references, parseErrors };
}
