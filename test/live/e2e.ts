/**
 * End-to-end check of the Screen Inspector against a real Expo web app
 * (../sandbox-app by default), in headless Chrome:
 *
 *   npm run test:live                        # starts `expo start --web` if nothing listens on :8081
 *   EXPO_URL=http://localhost:8081 APP_ROOT=/path/to/app npm run test:live
 *
 * Verifies: the app renders through the proxy, Metro's HMR socket works
 * through it (a real Fast Refresh edit, without a page reload), the inspector
 * script connects, hovering a category chip reports the right components with
 * the right file:line (checked against the source), click selects, Outline
 * draws boxes. Saves screenshots to ../screenshots/live-*.png.
 *
 * Needs the bundles (node esbuild.js) and Google Chrome.
 */
import * as assert from 'assert/strict';
import { spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { chromium } from 'playwright-core';
import { ProjectIndex } from '../../src/analyzer';
import { InspectorProxy, checkDevServer } from '../../src/live/proxy';
import type { FromPage, InspectorConfig, RawRow, ResolvedRow } from '../../src/live/protocol';
import { Symbolicator, resolveRows } from '../../src/live/resolve';

const extRoot = path.resolve(__dirname, '..', '..', ...(__dirname.includes(`${path.sep}out${path.sep}`) ? ['..'] : []));
const appRoot = path.resolve(process.env.APP_ROOT ?? path.join(extRoot, '..', 'sandbox-app'));
const target = process.env.EXPO_URL ?? 'http://localhost:8081';
const outDir = path.resolve(process.env.SCREENSHOT_DIR ?? path.join(extRoot, '..', 'screenshots'));
const chromePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const window: any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const document: any;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, fn: () => T | undefined | Promise<T | undefined>, timeoutMs = 20000): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

/** 1-based line of the first line in `file` containing `needle`. */
function lineOf(file: string, needle: string): number {
  const i = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .findIndex((l) => l.includes(needle));
  assert.ok(i >= 0, `${needle} not found in ${file}`);
  return i + 1;
}

const fmt = (r: ResolvedRow): string =>
  `${r.kind.padEnd(9)} ${r.name.padEnd(22)} ${r.usedAt ? `${r.usedAt.rel}:${r.usedAt.line + 1}` : '-'}${r.via === 'static' ? ' (static)' : ''}${
    r.definedIn && r.kind === 'user' ? `  def ${r.definedIn.rel}:${r.definedIn.line + 1}` : ''
  }${r.route ? '  [route]' : ''}${r.styleSource ? `  style={${r.styleSource}}` : ''}`;

async function ensureExpo(): Promise<ChildProcess | undefined> {
  if (await checkDevServer(target)) return undefined;
  const port = new URL(target).port || '8081';
  console.log(`starting expo start --web --port ${port} in ${appRoot}`);
  const child = spawn('npx', ['expo', 'start', '--web', '--port', port], {
    cwd: appRoot,
    env: { ...process.env, EXPO_NO_TELEMETRY: '1', BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  child.stdout?.on('data', () => undefined);
  child.stderr?.on('data', () => undefined);
  await waitFor('Metro', () => checkDevServer(target), 90000);
  return child;
}

async function main(): Promise<void> {
  fs.mkdirSync(outDir, { recursive: true });
  const expo = await ensureExpo();
  const index = new ProjectIndex(appRoot);
  await index.indexAll();
  const userComponents = [...new Set(index.allComponents().map((c) => c.name))];
  console.log(`indexed ${index.fileCount} files, ${userComponents.length} component names`);

  const received: FromPage[] = [];
  const config: InspectorConfig = { inspect: false, outline: false, showLibrary: false, userComponents };
  const proxy = new InspectorProxy({ target, inspectorScript: () => fs.readFileSync(path.join(extRoot, 'dist', 'inspector.js')) });
  proxy.on('message', (m) => received.push(m));
  proxy.on('connect', (c) => proxy.sendTo(c, { type: 'config', ...config }));
  const proxyUrl = await proxy.start();
  console.log(`proxy ${proxyUrl} -> ${target}`);
  const setConfig = (c: Partial<InspectorConfig>): void => {
    Object.assign(config, c);
    proxy.send({ type: 'config', ...config });
  };
  const lastOf = <T extends FromPage['type']>(type: T): Extract<FromPage, { type: T }> | undefined =>
    received.filter((m) => m.type === type).pop() as Extract<FromPage, { type: T }> | undefined;

  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const browsePath = path.join(appRoot, 'src', 'app', '(tabs)', 'browse.tsx');
  const browseSource = fs.readFileSync(browsePath, 'utf8');
  let failed = false;
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const sockets: { url: string; frames: number }[] = [];
    page.on('websocket', (ws) => {
      const s = { url: ws.url(), frames: 0 };
      sockets.push(s);
      ws.on('framereceived', () => s.frames++);
    });

    // 1. App renders through the proxy, inspector connects.
    await page.goto(`${proxyUrl}/browse`, { waitUntil: 'load' });
    await page.getByText('Coffee', { exact: true }).first().waitFor({ timeout: 60000 });
    await page.waitForFunction(() => window.__EXPO_MAP__?.connected === true, undefined, { timeout: 10000 });
    assert.ok(received.some((m) => m.type === 'hello'), 'inspector said hello');
    console.log('✓ app rendered through the proxy; inspector script connected');

    // 2. Metro's HMR socket goes through the proxy, and Fast Refresh applies an edit without reloading.
    const hot = await waitFor('HMR socket', () => sockets.find((s) => s.url.startsWith(proxyUrl.replace('http', 'ws')) && s.url.includes('/hot')));
    await page.evaluate(() => (window.__e2eMarker = 42));
    fs.writeFileSync(browsePath, browseSource.replace('Find something good', 'Find something great'));
    try {
      await page.getByText('Find something great').waitFor({ timeout: 30000 });
      assert.equal(await page.evaluate(() => window.__e2eMarker), 42, 'page was not reloaded');
      console.log(`✓ Fast Refresh through the proxy (${hot.url.split('?')[0]}, ${hot.frames} frames received, no reload)`);
    } finally {
      fs.writeFileSync(browsePath, browseSource);
    }
    await page.getByText('Find something good').waitFor({ timeout: 30000 });

    // 3. Inspect: hover the "Coffee" chip.
    setConfig({ inspect: true });
    await page.waitForFunction(() => window.__EXPO_MAP__.config.inspect === true);
    const chip = page.getByText('Coffee', { exact: true }).first();
    const box = (await chip.boundingBox())!;
    const before = received.length;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    // The pointer passes over other elements on its way: wait for the stack of the chip itself.
    const hover = await waitFor('hover stack', () =>
      (received.slice(before).filter((m) => m.type === 'stack') as Extract<FromPage, { type: 'stack' }>[]).find((m) => m.rows[0]?.text === 'Coffee'),
    );
    const symbolicator = new Symbolicator(target);
    const t0 = Date.now();
    const rows = await resolveRows(hover.rows as RawRow[], { symbolicator, index, root: appRoot });
    console.log(`hover stack (resolved in ${Date.now() - t0} ms):\n  ${rows.map(fmt).join('\n  ')}`);
    await page.screenshot({ path: path.join(outDir, 'live-inspect-hover.png') });

    const chipFile = path.join(appRoot, 'src', 'components', 'browse', 'CategoryChip.tsx');
    const rowFile = path.join(appRoot, 'src', 'components', 'browse', 'CategoryRow.tsx');
    const find = (name: string): ResolvedRow => {
      const r = rows.find((x) => x.name === name);
      assert.ok(r, `${name} in stack`);
      return r;
    };
    const expectAt = (name: string, file: string, needle: string): void => {
      const r = find(name);
      assert.equal(r.usedAt?.file, file, `${name} file`);
      assert.equal(r.usedAt!.line + 1, lineOf(file, needle), `${name} line`);
      assert.equal(r.via, 'symbolicated', `${name} located from the live stack`);
    };
    assert.equal(rows[0].name, 'Text', 'innermost is the Text');
    expectAt('Text', chipFile, '<Text');
    expectAt('Pressable', chipFile, '<Pressable');
    expectAt('CategoryChip', rowFile, '<CategoryChip');
    expectAt('CategoryRow', browsePath, '<CategoryRow');
    assert.equal(find('CategoryChip').kind, 'user');
    assert.equal(find('CategoryChip').definedIn?.file, chipFile);
    assert.equal(find('CategoryChip').definedIn!.line + 1, lineOf(chipFile, 'export function CategoryChip'));
    assert.equal(find('Pressable').kind, 'primitive');
    assert.match(find('Text').styleSource ?? '', /styles\.label/);
    assert.equal(find('Text').text, 'Coffee');
    assert.ok(find('BrowseScreen').route, 'BrowseScreen is a route');
    assert.equal(find('TabLayout').definedIn?.file, path.join(appRoot, 'src', 'app', '(tabs)', '_layout.tsx'));
    assert.ok(find('TabLayout').route && find('RootLayout').route, 'layouts are listed as routes');
    assert.ok(!rows.some((r) => r.kind === 'library'), 'no library internals by default');
    console.log('✓ hover stack: Text/Pressable in CategoryChip.tsx, CategoryChip at CategoryRow.tsx, correct lines');

    // 4. Click selects (the app does not get the click) and leaves inspect mode.
    const n = received.length;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const sel = await waitFor('select', () => received.slice(n).find((m) => m.type === 'stack' && m.reason === 'select'));
    assert.ok(sel);
    await waitFor('inspect off', () => lastOf('state')?.inspect === false || undefined);
    console.log('✓ click selected the chip and left inspect mode');

    // 5. "Show library" lists the internals too.
    setConfig({ showLibrary: true });
    await page.waitForFunction(() => window.__EXPO_MAP__.config.showLibrary === true);
    const all: RawRow[] = await page.evaluate(([x, y]: number[]) => window.__EXPO_MAP__.stackAt(x, y), [box.x + box.width / 2, box.y + box.height / 2]);
    assert.ok(all.length > rows.length + 5, `library rows shown (${all.length} vs ${rows.length})`);
    setConfig({ showLibrary: false });
    console.log(`✓ library toggle: ${all.length} rows with internals vs ${rows.length} without`);

    // 6. Outline all.
    const m0 = received.length;
    setConfig({ outline: true });
    const outline = await waitFor('outline', () => received.slice(m0).find((m) => m.type === 'outline') as Extract<FromPage, { type: 'outline' }> | undefined);
    for (const name of ['CategoryChip', 'CategoryRow', 'ProductCard', 'SearchBar', 'Header', 'BrowseScreen']) {
      assert.ok(outline.names.includes(name), `outline includes ${name}: ${outline.names.join(', ')}`);
    }
    const drawn = await page.evaluate(() => document.querySelectorAll('[data-expo-map="outline"] .expo-map-outline').length);
    assert.equal(drawn, outline.count);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(outDir, 'live-outline.png') });
    console.log(`✓ outline drew ${outline.count} boxes: ${outline.names.join(', ')}`);

    // 7. Turning everything off removes the overlay.
    setConfig({ outline: false, inspect: false });
    await page.waitForFunction(() => !document.querySelector('[data-expo-map="outline"]'));
    console.log('✓ off: overlay removed');
    await page.close();

    // 8. The panel UI (harness) with the real app in its iframe.
    const harness = pathToFileURL(path.join(extRoot, 'test', 'visual', 'inspector-harness.html')).href;
    for (const theme of ['dark', 'light'] as const) {
      // deviceScaleFactor 1: with emulated DPR, headless Chrome shrinks cross-origin iframes' viewports.
      const panel = await browser.newPage({ viewport: { width: 1360, height: 900 }, deviceScaleFactor: 1 });
      panel.on('pageerror', (e) => errors.push(`panel: ${e.message}`));
      await panel.goto(`${harness}?theme=${theme}&path=/browse`);
      await panel.waitForFunction(() => window.__posted.some((m: { type: string }) => m.type === 'ready'));
      if (theme === 'dark') {
        await panel.evaluate((t) => window.postMessage({ type: 'state', status: 'offline', target: t }, '*'), target);
        await panel.waitForTimeout(150);
        await panel.screenshot({ path: path.join(outDir, 'live-panel-offline.png') });
      }
      const c0 = proxy.clientCount;
      await panel.evaluate((u) => window.postMessage({ type: 'state', status: 'running', target: 'http://localhost:8081', appUrl: u }, '*'), proxyUrl);
      await waitFor('iframe client', () => proxy.clientCount > c0 || undefined, 60000);
      const frame = await waitFor('iframe', () => panel.frames().find((f) => f.url().startsWith(proxyUrl)));
      await frame.getByText('Coffee', { exact: true }).first().waitFor({ timeout: 60000 });
      const o0 = received.length;
      setConfig({ outline: theme === 'light' });
      if (theme === 'light') {
        await waitFor('outline', () => received.slice(o0).find((m) => m.type === 'outline' && m.count > 0));
        await panel.waitForTimeout(400);
        await panel.evaluate((m) => window.postMessage(m, '*'), lastOf('outline') as unknown as Record<string, unknown>);
      }
      await panel.evaluate(
        ([o]) => {
          window.postMessage({ type: 'clients', count: 1 }, '*');
          window.postMessage({ type: 'config', inspect: false, outline: o, showLibrary: false }, '*');
          window.postMessage({ type: 'route', href: 'http://x/browse' }, '*');
        },
        [theme === 'light'],
      );
      if (theme === 'dark') {
        // A real hover inside the panel's iframe, resolved like the extension does.
        setConfig({ inspect: true });
        await panel.evaluate(() => window.postMessage({ type: 'config', inspect: true, outline: false, showLibrary: false }, '*'));
        await frame.waitForFunction(() => window.__EXPO_MAP__.config.inspect === true, undefined, { polling: 50 });
        const b = (await frame.getByText('Bakery', { exact: true }).first().boundingBox())!;
        const h0 = received.length;
        await panel.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 3 });
        // Headless Chrome barely runs timers in an idle cross-origin iframe, so this step is
        // best effort (it is not flaky in a visible window); fall back to the verified rows.
        const st = await waitFor(
          'iframe hover',
          async () =>
            ((await frame.evaluate(() => 0)) === 0 || undefined) &&
            (received.slice(h0).filter((m) => m.type === 'stack') as Extract<FromPage, { type: 'stack' }>[]).find((m) =>
              m.rows.some((r) => r.name === 'CategoryChip' && r.props?.includes('"Bakery"')),
            ),
          8000,
        ).catch(() => undefined);
        const live = st ? await resolveRows(st.rows, { symbolicator, index, root: appRoot }) : rows;
        console.log(st ? '✓ hover inside the panel iframe resolved' : '~ hover inside the headless panel iframe not delivered; using the verified stack');
        await panel.evaluate((r) => window.postMessage({ type: 'stack', reason: 'hover', rows: r }, '*'), live as unknown as Record<string, unknown>[]);
      } else {
        await panel.evaluate((r) => window.postMessage({ type: 'stack', reason: 'select', rows: r }, '*'), rows as unknown as Record<string, unknown>[]);
      }
      await panel.waitForTimeout(theme === 'light' ? 600 : 300);
      await panel.screenshot({ path: path.join(outDir, `live-panel-${theme}.png`) });
      setConfig({ outline: false, inspect: false });
      await panel.close();
    }
    console.log('✓ panel screenshots saved');
    assert.deepEqual(
      errors.filter((e) => !/hydrat/i.test(e)),
      [],
      'no page errors',
    );
    console.log(`\nScreenshots in ${outDir}: live-inspect-hover.png, live-outline.png, live-panel-dark.png, live-panel-light.png, live-panel-offline.png`);
  } catch (e) {
    failed = true;
    console.error('✗', e);
  } finally {
    if (fs.readFileSync(browsePath, 'utf8') !== browseSource) fs.writeFileSync(browsePath, browseSource);
    await browser.close();
    await proxy.stop();
    if (expo?.pid) {
      try {
        process.kill(-expo.pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  }
  process.exit(failed ? 1 : 0);
}

void main();
