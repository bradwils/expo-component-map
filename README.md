# Expo Component Map

A VS Code extension that shows how an Expo Router app fits together:

- **Routes**: the routes under `app/` (or `src/app/`), what each `_layout` renders (Stack, Tabs, NativeTabs, Drawer or Slot), and how that navigator is set up. For example, each `NativeTabs.Trigger name="index"` with its `Icon`, `Label` and `Badge` is linked to the route file it opens.
- **Components**: every component in your project, what it renders, and every place it is used. You can also turn on package components such as `NativeTabs.Trigger`, `View` or `Link` to answer questions like "where is `NativeTabs.Trigger.Icon` used?".

- **Map**: an interactive, pan-and-zoom picture of the same information (see [The Map](#the-map)).

Click any row to jump to that file and line.

The Routes, Components and Map views only read your source files, so they don't need Metro, a simulator or a running app. The optional **Screen Inspector** (see [Screen Inspector (web)](#screen-inspector-web)) connects to your running Expo web dev server.

## Install

1. Download the latest `expo-component-map-*.vsix` from the [Releases page](https://github.com/bradwils/expo-component-map/releases/latest).
2. Install it with one of these:
   - **In VS Code:** open the Extensions view (`Cmd+Shift+X` / `Ctrl+Shift+X`), click the `…` menu at the top, choose **Install from VSIX…** and pick the file.
   - **From a terminal:**
     ```bash
     code --install-extension expo-component-map-0.3.0.vsix
     ```
     (On macOS, if `code` isn't found, run **Shell Command: Install 'code' command in PATH** from the Command Palette first.)
3. Open your Expo project folder in VS Code and click the **Expo Map** icon in the Activity Bar.

Useful commands (Command Palette, `Cmd+Shift+P` / `Ctrl+Shift+P`):

- **Expo Map: Open Map**: the interactive graph.
- **Expo Map: Show Where Used**: right-click a component name in the editor.
- **Expo Map: Open Screen Inspector**: run `npx expo start --web` in your project first, then hover over your app to see which component and file draws each part.

To update, install a newer `.vsix` the same way. To remove it, uninstall it from the Extensions view.

> The development setup below mentions a `../sandbox-app` test project. It isn't part of this repository: use **"Run Extension (choose a project folder…)"** to point it at any Expo project.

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

## The Map

Run **Expo Map: Open Map** from the Command Palette, or click the hierarchy icon in the title bar of the Routes or Components view. The map opens in a panel beside your editor. Running the command again brings the same panel back.

It has two modes (buttons in the toolbar):

- **App structure** (the default). It starts at the root `_layout`, then shows the navigator it renders (`<Stack>`, `<NativeTabs>`, …), every `Stack.Screen` / `NativeTabs.Trigger`, and the `Icon`, `Label` and `Badge` inside each Trigger, with the props you passed (`sf="house.fill"`, `“Home”`). A dashed blue arrow goes from each Trigger or Screen to the route file it opens. That route node also stands for its screen component (`index.tsx · HomeScreen · /`), and its children are the components that screen renders. Routes that the navigator picks up without a Screen/Trigger of their own hang off the navigator with a dotted line. A shared component such as `Card` appears under every parent that renders it. Select one copy and the others get a faint outline.
- **Focus component**. Type in the search box (or press `/`) and pick any component: your own, a package component such as `NativeTabs.Trigger.Icon`, a screen or a route. The map then shows who renders it, up to the route or layout that hosts it (above), and what it renders, two levels down (below). Choosing a component in the Components view, or running **Show Where Used**, also focuses it here if the map is open.

| Action | How |
| --- | --- |
| Pan / zoom | Drag the background, or two-finger scroll on a trackpad (Shift+wheel pans sideways). Pinch, or ctrl+scroll, zooms around the pointer. **Fit** (or `F`) shows everything. |
| Details | Click a node. The sidebar shows its kind, file and line, props, "Used in N" and "Renders N", with **Open file**, **Expand/Collapse** and **Focus** buttons. |
| Open the source | Double-click a node, or click the file link in the sidebar. |
| Expand / collapse | Click the small `+N` / `−` handle under a node, use the sidebar button, or press Enter. Big lists show the first 25 children and a "+ N more…" node. **Reset** goes back to the starting view. |
| Hover | Shows the full name, file and line. |
| Package components | **Package components** shows or hides everything that comes from a package. **Hide RN primitives** (on by default) hides `View`, `Text`, `Pressable`, `ScrollView` and the like. Navigator items such as `NativeTabs.Trigger.Icon` are always shown in App structure. |
| Follow editor | On by default. The nodes for the file in the active editor are highlighted and the map gently scrolls to them, expanding the tree if needed. |
| Layout direction | **↓ / →** switches between top-down and left-to-right. |

The map updates by itself about half a second after the index changes (when you save a file), and keeps your zoom, expansion and selection. It is drawn with [cytoscape.js](https://js.cytoscape.org/) and the dagre layout, bundled into `dist/webview.js` (about 530 KB minified; nothing is loaded from the internet). Colours come from your VS Code theme. At most 400 nodes are drawn at once and collapsed parts of the tree are never computed, so it stays responsive on large apps.

### Things to try

| Action | How |
| --- | --- |
| Where is this component used? | Right-click a component name or JSX tag in the editor, then **Expo Map: Show Where Used** (also in the Command Palette). On `NativeTabs.Trigger.Icon`, the part under the cursor decides which one you get: `NativeTabs`, `NativeTabs.Trigger` or `NativeTabs.Trigger.Icon`. |
| Show package components | Click the 📦 button in the Components view title bar, or set `"expoMap.showExternalComponents": true`. |
| Filter | Click the filter button and type part of a name, file path or package. The clear button resets it. |
| See what a screen renders | Routes → a route file → its screen component → expand. Local components can be expanded further into their own render trees. |
| Re-index everything | Click the refresh button in either view. |
| How is my tab bar built? | **Expo Map: Open Map**. Follow `(tabs)/_layout.tsx` → `<NativeTabs>` → each `<NativeTabs.Trigger>` with its Icon/Label/Badge and the screen it opens. |

### Install it as a normal extension (.vsix)

```bash
npx @vscode/vsce package           # creates expo-component-map-<version>.vsix
code --install-extension expo-component-map-0.3.0.vsix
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
- **Map unit tests** (`test/unit/map.test.ts`) cover `src/map/derive.ts`: the App structure tree (NativeTabs Triggers under the `(tabs)` layout, implicit routes, nested layouts), the toggles, expansion limits and the Focus neighbourhood.
- **Screenshots**: `npm run screenshots` indexes `../sandbox-app`, loads `test/visual/map-harness.html` (the real `dist/webview.js` outside VS Code) in headless Google Chrome through `playwright-core`, and saves PNGs to `../screenshots/`. Pass another folder with `node out/test/visual/screenshot.js /path/to/app`. Set `CHROME_PATH` if Chrome is not in `/Applications`.
- **Integration test** (`test/integration/`) uses `@vscode/test-electron` to start the VS Code that is already installed at `/Applications/Visual Studio Code.app` (nothing is downloaded). It opens `basic-app` and checks that both views return the expected nodes, that "Show Where Used" works, that the Map panel opens and its webview reports back a drawing with nodes (also in Focus mode), and that creating or deleting a file updates the views. It uses its own profile in `.vscode-test/`, so it runs even while your normal VS Code is open. A VS Code window appears briefly. Set `VSCODE_EXECUTABLE` to use a different VS Code binary.

---

## How it works (architecture)

```
src/
  extension.ts          entry point: creates views, registers commands
  projectService.ts     picks the workspace folder, background indexing, debounced file watcher
  mapPanel.ts           the Map WebviewPanel: sends buildGraph() output to the webview, opens files it asks for
  map/derive.ts         pure: App structure tree, Focus neighbourhood, search (shared by tests and the webview)
  webview/main.ts       runs inside the webview: cytoscape + dagre drawing, toolbar, sidebar (own tsconfig with DOM types)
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
    graph.ts            buildGraph(index): JSON-serializable nodes/edges (routes, layouts, navigator items, components) for the Map
    graphTypes.ts       the graph's types, free of Node imports so the webview can use them
    index.ts            public exports
```

1. **Parsing.** Each `.ts/.tsx/.js/.jsx` file is parsed on its own with `ts.createSourceFile`. This is TypeScript's parser only, with no type checker, so it takes about a millisecond per file. The parser records imports, re-exports, component definitions and every JSX element. For each element it keeps the full tag (such as `NativeTabs.Trigger.Icon`), the position, the parent element, the enclosing component, and the literal props.
2. **Resolving.** For each JSX tag, the parser's results are used to find where it comes from. The import is followed through barrels such as `export * from`, `export { default as X } from` and namespace imports. A tag ends up either in a component in your workspace or in a package such as `expo-router/native-tabs`.
3. **Routes.** The files under `app/` or `src/app/` are mapped with Expo Router's rules: `_layout`, `(group)`, `[param]`, `[...rest]`, `+not-found`, `+html`, `+api` and platform suffixes. The extension then looks for the navigator in each `_layout`. If the layout only renders a local component such as `<AppTabs/>`, the extension follows that component, up to two levels deep. Each `name="…"` is matched to a route file.
4. **Updates.** A file watcher queues changed files and re-parses only those after 250 ms of quiet. Cross-file data is rebuilt lazily the next time a view needs it. Ignored folders: `node_modules`, `.expo` and `.git` anywhere, plus `ios`, `android`, `dist`, `build`, `web-build`, `coverage` and `out` at the workspace root.

## Known limitations (v1)

- Map: the layout is recomputed from scratch on every expand/collapse or refresh, so nodes can shift (the node you clicked stays put). It is a static picture of your source, not of the running app.

- Static analysis only. Components rendered through variables, maps of components or `React.createElement` aren't traced, and neither are props like `tabBarIcon={() => …}` beyond the JSX written inline.
- Compound local components (`<Card.Header>` where `Card.Header = …` is assigned) show as unresolved.
- When both `Button.tsx` and `Button.ios.tsx` exist, imports resolve to `Button.tsx`, the way TypeScript does. Usage counts are shared across all platform variants.
- Only the first workspace folder that looks like an Expo app is indexed in multi-root workspaces.
- A custom `root` for Expo Router (set through the `expo-router` plugin in `app.json`) isn't read; only `app/` and `src/app/` are checked.

## Screen Inspector (web)

See your app running on **web** inside VS Code and find out which component draws each part of the screen.

1. Start Expo for web: `npx expo start --web` (or click **Start Expo web** in the inspector).
2. Run **Expo Map: Open Screen Inspector (web)** (also the phone icon in the Routes/Components views, or **Screen Inspector** in the Map toolbar).
3. The app opens in a phone-sized frame (iPhone, Pixel, small phone, tablet or fill). Then:
   - **Inspect**: hover anything to highlight it and list the components that draw it, innermost first. Each row shows where that JSX is written (`CategoryRow.tsx:23`, click to open it), where the component is defined, its props, and its style (`style={[styles.chip, …]}` as written, plus the resolved values). Click to select (the app does not receive that click). Esc cancels.
   - **Outline**: draws a labelled box around every one of your components on the current screen.
   - **Library**: also list react-native-web and expo-router internals (and outline primitives).
   - **↗** opens the same inspected URL in your browser.

Rows marked **yours** are components from your project, **RN** rows are React Native / package components you wrote in that JSX (`<Pressable>`, `<ScrollView>`), and **screen** rows are routes and layouts.

How it works: the panel starts a small local proxy in front of the dev server (setting `expoMap.devServerUrl`, default `http://localhost:8081`). The proxy adds the inspector script to the page and passes everything else through, including Fast Refresh. Locations come from React's development stacks, which Metro symbolicates, with the static index as a fallback. Nothing runs until the panel is open, and closing it stops the proxy. Your normal `localhost:8081` page is never modified.

Limitations:

- Web only (development builds of React 19 / Expo SDK 52+). Native iOS/Android screens are not inspected.
- Lines come from Metro's source maps. If symbolication fails, rows are located by name and marked “(by name)”.
- Components are recognised as “yours” by name. A package component that shares a name with one of yours is detected once its location is resolved.
- `NativeTabs` renders a simple web tab bar. `NativeTabs.Trigger.VectorIcon` is not supported on web and crashes server rendering, so guard it with `Platform.OS !== 'web'`.
- Tests: `npm run test:live` runs an end-to-end check against `../sandbox-app` in headless Chrome.
