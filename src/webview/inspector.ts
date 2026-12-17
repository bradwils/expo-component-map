/**
 * Screen Inspector panel UI (runs in the VS Code webview). Shows the Expo web
 * app (through the inspector proxy) in a phone-sized iframe, a toolbar, and
 * the component stack of the hovered/selected element. All data comes from
 * the extension (src/live/inspectorPanel.ts); the iframe itself talks to the
 * extension over its own WebSocket.
 */
import type { ResolvedRow, SourceLoc } from '../live/protocol';

interface VsCodeApi {
  postMessage(m: unknown): void;
  getState(): unknown;
  setState(s: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();

type Status = 'checking' | 'offline' | 'running';

interface Device {
  id: string;
  label: string;
  w: number;
  h: number;
}
const DEVICES: Device[] = [
  { id: 'iphone', label: 'iPhone 15 · 390×844', w: 390, h: 844 },
  { id: 'pixel', label: 'Pixel 8 · 412×915', w: 412, h: 915 },
  { id: 'small', label: 'Small phone · 360×640', w: 360, h: 640 },
  { id: 'tablet', label: 'Tablet · 768×1024', w: 768, h: 1024 },
  { id: 'fill', label: 'Fill panel', w: 0, h: 0 },
];

interface Saved {
  device: string;
  path: string;
}
const saved: Saved = { device: 'iphone', path: '/', ...((vscode.getState() as Partial<Saved>) ?? {}) };

const state = {
  status: 'checking' as Status,
  target: '',
  appUrl: '',
  inspect: false,
  outline: false,
  showLibrary: false,
  clients: 0,
  outlineCount: 0,
  rows: [] as ResolvedRow[],
  reason: '' as '' | 'hover' | 'select',
  pinned: -1,
};

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { cls?: string } = {}, ...kids: (Node | string | undefined)[]): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  const { cls, ...rest } = props;
  if (cls) el.className = cls;
  Object.assign(el, rest);
  for (const k of kids) if (k !== undefined) el.append(k);
  return el;
};

const inspectBtn = h('button', { cls: 'tool toggle', id: 'inspect', title: 'Inspect (hover the app to see which components draw it; click to select; Esc cancels)' }, h('span', { cls: 'ico', textContent: '⌖' }), 'Inspect');
const outlineBtn = h('button', { cls: 'tool toggle', id: 'outline', title: 'Outline every one of your components on this screen' }, h('span', { cls: 'ico', textContent: '▢' }), 'Outline');
const libBox = h('input', { type: 'checkbox', id: 'lib' });
const libLabel = h('label', { cls: 'check', title: 'Also list react-native-web / expo-router internals (and outline primitives such as View, Text, Pressable)' }, libBox, 'Library');
const deviceSel = h('select', { id: 'device', title: 'Screen size' });
for (const d of DEVICES) deviceSel.append(h('option', { value: d.id, textContent: d.label }));
deviceSel.value = saved.device;
const pathInput = h('input', { id: 'path', value: saved.path, spellcheck: false, title: 'Route (press Enter to go)' });
const reloadBtn = h('button', { cls: 'tool icon', id: 'reload', title: 'Reload the app', textContent: '⟳' });
const externalBtn = h('button', { cls: 'tool icon', id: 'external', title: 'Open in your browser (inspector included)', textContent: '↗' });
const statusEl = h('span', { id: 'status' });

const toolbar = h('div', { id: 'toolbar' }, inspectBtn, outlineBtn, libLabel, h('span', { cls: 'sep' }), deviceSel, pathInput, reloadBtn, externalBtn, statusEl);

const iframe = h('iframe', { id: 'app', title: 'Expo web app' });
iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads');
iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
const screen = h('div', { id: 'screen' }, iframe);
const frame = h('div', { id: 'frame' }, screen);
const stage = h('div', { id: 'stage' }, frame);

const sideHead = h('div', { id: 'side-head' });
const crumbs = h('div', { id: 'crumbs' });
const rowsEl = h('div', { id: 'rows' });
const side = h('div', { id: 'side' }, sideHead, crumbs, rowsEl);

const offline = h('div', { id: 'offline' });
const main = h('div', { id: 'main' }, stage, side);
document.body.append(toolbar, main, offline);

// ---------------------------------------------------------------------------
// Device frame
// ---------------------------------------------------------------------------

function layoutFrame(): void {
  const d = DEVICES.find((x) => x.id === deviceSel.value) ?? DEVICES[0];
  const fill = d.id === 'fill';
  frame.classList.toggle('fill', fill);
  if (fill) {
    screen.style.width = screen.style.height = '';
    frame.style.transform = '';
    frame.style.width = frame.style.height = '';
    return;
  }
  const bezel = 12;
  const fw = d.w + bezel * 2;
  const fh = d.h + bezel * 2;
  screen.style.width = `${d.w}px`;
  screen.style.height = `${d.h}px`;
  frame.style.width = `${fw}px`;
  frame.style.height = `${fh}px`;
  const sw = stage.clientWidth - 24;
  const sh = stage.clientHeight - 24;
  const scale = Math.min(1, sw / fw, sh / fh);
  frame.style.transform = `scale(${scale})`;
  frame.style.margin = `${(fh * scale - fh) / 2}px ${(fw * scale - fw) / 2}px`;
}
new ResizeObserver(layoutFrame).observe(stage);

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const post = (m: unknown): void => vscode.postMessage(m);
const save = (): void => vscode.setState(saved);

function setAppPath(p: string): void {
  if (!p.startsWith('/')) p = `/${p}`;
  saved.path = p;
  save();
  pathInput.value = p;
  if (state.appUrl) iframe.src = state.appUrl.replace(/\/$/, '') + p;
}

function renderToolbar(): void {
  inspectBtn.classList.toggle('on', state.inspect);
  outlineBtn.classList.toggle('on', state.outline);
  libBox.checked = state.showLibrary;
  const running = state.status === 'running';
  for (const el of [inspectBtn, outlineBtn, libBox, reloadBtn, externalBtn, pathInput]) el.disabled = !running;
  statusEl.textContent =
    state.status === 'running'
      ? state.clients
        ? `● connected${state.outline ? ` · ${state.outlineCount} outlined` : ''}`
        : '○ waiting for app…'
      : state.status === 'checking'
        ? 'checking…'
        : '○ not running';
  statusEl.className = state.status === 'running' && state.clients ? 'ok' : '';
}

function renderOffline(): void {
  const show = state.status !== 'running';
  offline.style.display = show ? 'flex' : 'none';
  main.style.display = show ? 'none' : 'flex';
  if (!show) return;
  offline.replaceChildren(
    h(
      'div',
      { cls: 'card' },
      h('h2', { textContent: state.status === 'checking' ? 'Looking for the Expo dev server…' : 'Expo web is not running' }),
      h('p', {}, 'The Screen Inspector shows your app as it runs on ', h('b', { textContent: 'web' }), ', and tells you which component draws each part of the screen.'),
      h('p', { cls: 'muted' }, 'Looking at ', h('code', { textContent: state.target || 'http://localhost:8081' }), ' (setting ', h('code', { textContent: 'expoMap.devServerUrl' }), ').'),
      h(
        'div',
        { cls: 'actions' },
        h('button', { cls: 'primary', id: 'start', textContent: 'Start Expo web', onclick: () => post({ type: 'startExpo' }) }),
        h('button', { id: 'retry', textContent: 'Retry', onclick: () => post({ type: 'retry' }) }),
      ),
      h('p', { cls: 'muted small' }, 'Start runs ', h('code', { textContent: 'npx expo start --web' }), ' in a terminal. Already running it yourself? This page connects automatically.'),
    ),
  );
}

const kindLabel: Record<string, string> = { user: 'yours', primitive: 'RN', library: 'lib', host: 'DOM' };

function locLink(l: SourceLoc | undefined, prefix = ''): HTMLElement | undefined {
  if (!l) return undefined;
  const base = l.rel.split('/').pop() ?? l.rel;
  return h('a', {
    cls: 'loc',
    textContent: `${prefix}${base}:${l.line + 1}`,
    title: `${l.rel}:${l.line + 1}`,
    href: '#',
    onclick: (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      post({ type: 'open', file: l.file, line: l.line, col: l.col });
    },
  });
}

function styleLine(r: ResolvedRow): HTMLElement | undefined {
  const parts: string[] = [];
  if (r.style) for (const [k, v] of Object.entries(r.style)) parts.push(`${k}: ${v}`);
  if (!parts.length && !r.styleSource) return undefined;
  return h(
    'div',
    { cls: 'style', title: parts.join('\n') },
    r.styleSource ? h('span', { cls: 'src', textContent: `style={${r.styleSource.length > 60 ? `${r.styleSource.slice(0, 59)}…` : r.styleSource}}` }) : undefined,
    parts.length ? h('span', { cls: 'vals', textContent: parts.join(' · ') }) : undefined,
  );
}

function renderRows(): void {
  const rows = state.rows;
  if (!rows.length) {
    sideHead.replaceChildren(h('div', { cls: 'title', textContent: 'Component stack' }));
    crumbs.replaceChildren();
    rowsEl.replaceChildren(
      h(
        'div',
        { cls: 'empty' },
        h('p', {}, h('b', { textContent: 'Inspect' }), ': point at anything in the app to see the components that draw it (innermost first), where each one is written, its props and style. Click to select it.'),
        h('p', {}, h('b', { textContent: 'Outline' }), ': draw a labelled box around every one of your components on the current screen.'),
        h('p', { cls: 'muted' }, 'Click a file:line to open it. Rows marked “yours” are components from your project; “RN” rows are React Native components you wrote in that JSX.'),
      ),
    );
    return;
  }
  sideHead.replaceChildren(
    h('div', { cls: 'title', textContent: state.reason === 'select' ? 'Selected' : 'Under the pointer' }),
    h('div', { cls: 'muted small', textContent: 'innermost first · click a row to open its JSX' }),
  );
  // Breadcrumb, outermost -> innermost.
  crumbs.replaceChildren(
    ...rows
      .slice()
      .reverse()
      .flatMap((r, i) => [
        i ? h('span', { cls: 'sep', textContent: '›' }) : undefined,
        h('span', { cls: `crumb ${r.kind}${r.route ? ' route' : ''}`, textContent: r.name, onclick: () => document.getElementById(`row-${r.id}`)?.scrollIntoView({ block: 'nearest' }) }),
      ])
      .filter((x): x is HTMLElement => !!x),
  );
  rowsEl.replaceChildren(
    ...rows.map((r) => {
      const badge = r.route ? 'screen' : kindLabel[r.kind];
      const el = h(
        'div',
        { cls: `row ${r.kind}${r.route ? ' route' : ''}`, id: `row-${r.id}` },
        h(
          'div',
          { cls: 'line1' },
          h('span', { cls: `badge ${r.route ? 'route' : r.kind}`, textContent: badge }),
          h('span', { cls: 'name', textContent: r.name }),
          r.text ? h('span', { cls: 'text', textContent: `“${r.text}”` }) : undefined,
          r.box ? h('span', { cls: 'size', textContent: `${r.box.w}×${r.box.h}` }) : undefined,
        ),
        h(
          'div',
          { cls: 'line2' },
          r.usedAt ? h('span', { cls: 'muted', textContent: r.route ? 'route ' : 'in ' }) : undefined,
          r.route ? locLink(r.definedIn) : locLink(r.usedAt),
          r.usedAt && r.via === 'static' ? h('span', { cls: 'muted', textContent: ' (by name)', title: 'Located through the static index, not the live stack' }) : undefined,
          r.kind === 'user' && !r.route && r.definedIn ? h('span', { cls: 'muted', textContent: ' · defined in ' }) : undefined,
          r.kind === 'user' && !r.route ? locLink(r.definedIn) : undefined,
          !r.usedAt && !r.definedIn ? h('span', { cls: 'muted', textContent: r.owner ? `rendered by ${r.owner}` : '' }) : undefined,
        ),
        r.props ? h('div', { cls: 'props', textContent: r.props, title: r.props }) : undefined,
        styleLine(r),
      );
      el.onmouseenter = () => post({ type: 'highlight', id: r.id });
      el.onmouseleave = () => post({ type: 'highlight', id: null });
      el.onclick = () => {
        const l = r.route ? r.definedIn : (r.usedAt ?? r.definedIn);
        if (l) post({ type: 'open', file: l.file, line: l.line, col: l.col });
      };
      return el;
    }),
  );
}

function render(): void {
  renderToolbar();
  renderOffline();
  renderRows();
}

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

inspectBtn.onclick = () => post({ type: 'toggle', key: 'inspect', value: !state.inspect });
outlineBtn.onclick = () => post({ type: 'toggle', key: 'outline', value: !state.outline });
libBox.onchange = () => post({ type: 'toggle', key: 'showLibrary', value: libBox.checked });
deviceSel.onchange = () => {
  saved.device = deviceSel.value;
  save();
  layoutFrame();
};
pathInput.onkeydown = (e) => {
  if (e.key === 'Enter') setAppPath(pathInput.value.trim() || '/');
};
reloadBtn.onclick = () => setAppPath(saved.path);
externalBtn.onclick = () => post({ type: 'openExternal', path: saved.path });

window.addEventListener('message', (e: MessageEvent) => {
  const m = e.data as { type: string; [k: string]: unknown };
  if (!m || typeof m.type !== 'string') return;
  switch (m.type) {
    case 'state': {
      const prevUrl = state.appUrl;
      state.status = m.status as Status;
      state.target = String(m.target ?? '');
      state.appUrl = String(m.appUrl ?? '');
      if (state.status === 'running' && state.appUrl && state.appUrl !== prevUrl) setAppPath(saved.path);
      if (state.status !== 'running') {
        state.clients = 0;
        state.rows = [];
      }
      render();
      layoutFrame();
      post({ type: 'rendered', status: state.status });
      break;
    }
    case 'config':
      state.inspect = !!m.inspect;
      state.outline = !!m.outline;
      state.showLibrary = !!m.showLibrary;
      renderToolbar();
      break;
    case 'clients':
      state.clients = Number(m.count);
      renderToolbar();
      break;
    case 'outline':
      state.outlineCount = Number(m.count);
      renderToolbar();
      break;
    case 'route': {
      try {
        const u = new URL(String(m.href));
        saved.path = u.pathname + u.search;
        save();
        if (document.activeElement !== pathInput) pathInput.value = saved.path;
      } catch {
        /* ignore */
      }
      break;
    }
    case 'stack':
      state.rows = m.rows as ResolvedRow[];
      state.reason = m.reason as 'hover' | 'select';
      renderRows();
      post({ type: 'rendered', status: state.status, rows: state.rows.length });
      break;
  }
});

render();
post({ type: 'ready' });
