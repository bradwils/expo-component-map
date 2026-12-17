/**
 * Visual check of the Map webview: indexes ../sandbox-app (or the folder given
 * as the first argument), loads test/visual/map-harness.html in headless
 * Chrome, sends it the graph and saves PNGs to ../screenshots/.
 *
 *   npm run screenshots            # sandbox-app
 *   node out/test/visual/screenshot.js /path/to/expo-app
 *
 * Uses playwright-core with the installed Google Chrome (nothing is
 * downloaded). Override with CHROME_PATH=/path/to/chrome.
 */
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { chromium, type Page } from 'playwright-core';
import { buildGraph, ProjectIndex } from '../../src/analyzer';

const extRoot = path.resolve(__dirname, '..', '..', ...(__dirname.includes(`${path.sep}out${path.sep}`) ? ['..'] : []));
const appRoot = path.resolve(process.argv[2] ?? path.join(extRoot, '..', 'sandbox-app'));
const outDir = path.resolve(process.env.SCREENSHOT_DIR ?? path.join(extRoot, '..', 'screenshots'));
const chromePath = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

type Posted = { type: string; nodeCount?: number; mode?: string };
/** The page's `window` (these callbacks run inside the browser). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
declare const window: any;

async function waitForRender(page: Page, after: number): Promise<Posted> {
  await page.waitForFunction((n) => (window.__posted as Posted[]).filter((m) => m.type === 'rendered').length > n, after);
  return page.evaluate(() => (window.__posted as Posted[]).filter((m) => m.type === 'rendered').pop()!);
}

const renderCount = (page: Page): Promise<number> =>
  page.evaluate(() => (window.__posted as Posted[]).filter((m) => m.type === 'rendered').length);

async function main(): Promise<void> {
  const index = new ProjectIndex(appRoot);
  await index.indexAll();
  const graph = buildGraph(index);
  console.log(`graph of ${appRoot}: ${graph.nodes.length} nodes, ${graph.edges.length} edges`);
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const shots: string[] = [];
  try {
    for (const themeName of ['dark', 'light'] as const) {
      const page = await browser.newPage({ viewport: { width: 1500, height: 950 }, deviceScaleFactor: 1.5 });
      page.on('pageerror', (e) => console.error('page error:', e.message));
      page.on('console', (m) => m.type() === 'error' && console.error('console:', m.text()));
      const url = pathToFileURL(path.join(extRoot, 'test', 'visual', 'map-harness.html')).href + `?theme=${themeName}`;
      await page.goto(url);
      await page.waitForFunction(() => (window.__posted as Posted[]).some((m) => m.type === 'ready'));

      const shot = async (name: string): Promise<void> => {
        const file = path.join(outDir, `${name}.png`);
        await page.waitForTimeout(150);
        await page.screenshot({ path: file });
        shots.push(file);
      };

      let n = await renderCount(page);
      await page.evaluate((g) => window.postMessage({ type: 'graph', graph: g }, '*'), graph as unknown as Record<string, unknown>);
      const first = await waitForRender(page, n);
      console.log(`${themeName}: structure rendered ${first.nodeCount} nodes`);

      if (themeName === 'dark') {
        await shot('map-structure-dark');

        // Follow editor: highlight the (tabs) layout file and select its NativeTabs node.
        n = await renderCount(page);
        const tabsLayout = path.join(appRoot, 'src', 'app', '(tabs)', '_layout.tsx');
        await page.evaluate((file) => window.postMessage({ type: 'activeFile', file }, '*'), tabsLayout);
        await page.waitForTimeout(500);
        await page.evaluate(() => {
          type N = { data(k: string): string; select(): void };
          const nodes: N[] = window.__expoMap.cy.nodes().toArray();
          nodes.find((x) => x.data('kind') === 'navigator' && String(x.data('display')).startsWith('<NativeTabs>'))?.select();
        });
        await shot('map-structure-selected-dark');

        // Focus mode through the search box, like a user would.
        n = await renderCount(page);
        await page.click('#search');
        await page.fill('#search', 'NativeTabs.Trigger.Icon');
        await page.waitForTimeout(100);
        await shot('map-search-autocomplete-dark');
        await page.keyboard.press('Enter');
        const focus = await waitForRender(page, n);
        console.log(`dark: focus NativeTabs.Trigger.Icon rendered ${focus.nodeCount} nodes`);
        await shot('map-focus-trigger-icon-dark');
      } else {
        await shot('map-structure-light');
        n = await renderCount(page);
        const card = graph.nodes.find((x) => x.kind === 'component' && x.label === 'Card');
        if (card) {
          await page.evaluate((id) => window.postMessage({ type: 'focus', id }, '*'), card.id);
          const focus = await waitForRender(page, n);
          console.log(`light: focus Card rendered ${focus.nodeCount} nodes`);
          await shot('map-focus-card-light');
        }
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  console.log(`saved:\n  ${shots.join('\n  ')}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
