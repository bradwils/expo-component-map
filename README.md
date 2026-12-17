# Expo Component Map

A VS Code extension that shows how an Expo Router app fits together:

- **Routes**: the routes under `app/` (or `src/app/`), what each `_layout` renders (Stack, Tabs, NativeTabs, Drawer or Slot), and how that navigator is set up. For example, each `NativeTabs.Trigger name="index"` with its `Icon`, `Label` and `Badge` is linked to the route file it opens.
- **Components**: every component in your project, what it renders, and every place it is used. You can also turn on package components such as `NativeTabs.Trigger`, `View` or `Link` to answer questions like "where is `NativeTabs.Trigger.Icon` used?".

Click any row to jump to that file and line.

The extension only reads your source files. It doesn't need Metro, a simulator or a running app.

---

## Quick start (never built a VS Code extension? start here)

You need **Node.js 18+** and **VS Code 1.90+**.

```bash
cd extension
npm install          # installs TypeScript, esbuild and the test tools
npm run compile      # type-checks and bundles src/ into dist/extension.js
```

### Run it from source (F5)

1. Open the `extension/` folder in VS Code (`File > Open Folder…`).
2. Press **F5**, or open the Run and Debug panel and start **"Run Extension"**.
   - VS Code builds the extension first (the `npm: compile` task).
   - A second window opens, titled **[Extension Development Host]**, with `../sandbox-app` as its workspace. Use **"Run Extension (fixture app)"** to open the small test app in `test/fixtures/basic-app` instead.
3. In the new window, click the **Expo Map** icon in the Activity Bar (the left-hand icon strip; the icon is three connected boxes).
4. You should see two views:
   - **Routes**: `src/app/` → `_layout` (Stack) → `(tabs)/` → `_layout` (NativeTabs) → `<NativeTabs>` → `<NativeTabs.Trigger> "index" → src/app/(tabs)/index.tsx` → `<NativeTabs.Trigger.Icon sf="house.fill">`, …
   - **Components**: `Card`, `ThemedText`, … Expand one to see **Renders** and **Used in (N)**.
5. Edit a file in the development window and save it. The views update in about a quarter of a second.
6. To pick up changes to the extension's own code, stop the debug session and press F5 again, or run **Developer: Reload Window** in the development window after `npm run compile`.

`console.log` output and breakpoints in `src/` work in the first window (Debug Console).

### Try it on your own Expo project

"Run Extension" always opens `../sandbox-app`. To look at your own app instead, use one of these:

- **Open your folder in the development window.** Start any of the "Run Extension" configurations, then in the **[Extension Development Host]** window choose **File > Open Folder…** and pick your project (the folder that contains `app.json` and `app/` or `src/app/`). The extension stays loaded in that window, whatever folder you open, and VS Code remembers the folder next time.
- **Choose the folder when you start.** In the Run and Debug panel, pick **"Run Extension (choose a project folder…)"** and press F5. VS Code asks for a path: paste the absolute path of your project (for example `/Users/me/work/my-expo-app`).
- **Install it for real.** Build a `.vsix` (see below) and install it in your normal VS Code. Then just open your project as usual; the **Expo Map** icon appears in the Activity Bar.

The extension reads files only. It doesn't change your project, and it doesn't need `npm install`, Metro or a simulator to have run there.

### Things to try

| Action | How |
| --- | --- |
| Where is this component used? | Right-click a component name or JSX tag in the editor, then **Expo Map: Show Where Used** (also in the Command Palette). On `NativeTabs.Trigger.Icon`, the part under the cursor decides which one you get: `NativeTabs`, `NativeTabs.Trigger` or `NativeTabs.Trigger.Icon`. |
| Show package components | Click the 📦 button in the Components view title bar, or set `"expoMap.showExternalComponents": true`. |
| Filter | Click the filter button and type part of a name, file path or package. The clear button resets it. |
| See what a screen renders | Routes → a route file → its screen component → expand. Local components can be expanded further into their own render trees. |
| Re-index everything | Click the refresh button in either view. |

### Install it as a normal extension (.vsix)

```bash
npx @vscode/vsce package           # creates expo-component-map-0.1.0.vsix
code --install-extension expo-component-map-0.1.0.vsix
```

You can also install it from VS Code: in the Extensions view, open the `…` menu, choose **Install from VSIX…**, and pick the file. To remove it, uninstall it from the Extensions view.

---

## Tests

```bash
npm test                 # all tests: unit tests, bundle, then integration tests
npm run test:unit        # analyzer unit tests only (fast, no VS Code needed)
npm run test:integration # launches your installed VS Code with the fixture app
```

- **Unit tests** (`test/unit/*.test.ts`, run with `node:test`) cover the analyzer against the fixture projects in `test/fixtures/`:
  - `basic-app`: SDK 58 style. It uses `src/app`, `@/*` and `@/assets/*` aliases, NativeTabs rendered from a component, `NativeTabs.Trigger.Icon/Label/Badge`, barrels, memo/forwardRef/class components and platform files.
  - `legacy-app`: SDK 54 style. It uses `app/`, standalone `Icon`/`Label`/`Badge` and `baseUrl`.
  - `no-router`: a project with no Expo Router folder.
- **Integration test** (`test/integration/`) uses `@vscode/test-electron` to start the VS Code that is already installed at `/Applications/Visual Studio Code.app` (nothing is downloaded). It opens `basic-app` and checks that both views return the expected nodes, that "Show Where Used" works, and that creating or deleting a file updates the views. It uses its own profile in `.vscode-test/`, so it runs even while your normal VS Code is open. A VS Code window appears briefly. Set `VSCODE_EXECUTABLE` to use a different VS Code binary.

---

## How it works (architecture)

```
src/
  extension.ts          entry point: creates views, registers commands
  projectService.ts     picks the workspace folder, background indexing, debounced file watcher
  views/
    providers.ts        RoutesProvider + ComponentsProvider (vscode.TreeDataProvider)
    nodes.ts            one class per kind of tree row (route, layout, JSX element, usage…)
    common.ts           formatting helpers (props, origins, "open file at line" command)
  analyzer/             pure Node.js: no `vscode` import, unit-tested directly
    model.ts            all data types in one place (FileAnalysis, JsxUsage, Origin, RouteNode, …)
    parser.ts           per-file facts via the TypeScript parser (imports, exports, components, JSX)
    resolver.ts         module resolution: relative, tsconfig paths/baseUrl, index files, .ios/.android/.native/.web
    routes.ts           Expo Router file conventions → route tree
    project.ts          ProjectIndex: cross-file resolution, where-used, layouts/navigators, render trees
    graph.ts            buildGraph(index): JSON-serializable nodes/edges for a future visual map
    index.ts            public exports
```

1. **Parsing.** Each `.ts/.tsx/.js/.jsx` file is parsed on its own with `ts.createSourceFile`. This is TypeScript's parser only, with no type checker, so it takes about a millisecond per file. The parser records imports, re-exports, component definitions and every JSX element. For each element it keeps the full tag (such as `NativeTabs.Trigger.Icon`), the position, the parent element, the enclosing component, and the literal props.
2. **Resolving.** For each JSX tag, the parser's results are used to find where it comes from. The import is followed through barrels such as `export * from`, `export { default as X } from` and namespace imports. A tag ends up either in a component in your workspace or in a package such as `expo-router/native-tabs`.
3. **Routes.** The files under `app/` or `src/app/` are mapped with Expo Router's rules: `_layout`, `(group)`, `[param]`, `[...rest]`, `+not-found`, `+html`, `+api` and platform suffixes. The extension then looks for the navigator in each `_layout`. If the layout only renders a local component such as `<AppTabs/>`, the extension follows that component, up to two levels deep. Each `name="…"` is matched to a route file.
4. **Updates.** A file watcher queues changed files and re-parses only those after 250 ms of quiet. Cross-file data is rebuilt lazily the next time a view needs it. Ignored folders: `node_modules`, `.expo` and `.git` anywhere, plus `ios`, `android`, `dist`, `build`, `web-build`, `coverage` and `out` at the workspace root.

## Known limitations (v1)

- Static analysis only. Components rendered through variables, maps of components or `React.createElement` aren't traced, and neither are props like `tabBarIcon={() => …}` beyond the JSX written inline.
- Compound local components (`<Card.Header>` where `Card.Header = …` is assigned) show as unresolved.
- When both `Button.tsx` and `Button.ios.tsx` exist, imports resolve to `Button.tsx`, the way TypeScript does. Usage counts are shared across all platform variants.
- Only the first workspace folder that looks like an Expo app is indexed in multi-root workspaces.
- A custom `root` for Expo Router (set through the `expo-router` plugin in `app.json`) isn't read; only `app/` and `src/app/` are checked.
