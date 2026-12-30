import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = path.resolve('C:/Users/juanc/AI Projects/city-link');
const mockDir = path.join(repoRoot, '.docs/design/ui-mock');
const outDir = path.join(repoRoot, '.docs/design/ui-screens');
const spikeDir = path.resolve(process.env.SPIKE_DIR);

const requireClient = createRequire(path.join(repoRoot, 'apps/client/package.json'));
const { chromium } = requireClient('@playwright/test');
const pixiPath = path.join(repoRoot, 'apps/client/node_modules/pixi.js/dist/pixi.mjs');
const pixiCode = readFileSync(pixiPath, 'utf8');
const { HOST, startServer } = await import(pathToFileURL(path.join(mockDir, 'server.mjs')).href);

const ids = ['J2', 'J3'];
const port = 4197;
const scale = 1.25;
const quality = 75;
const gpuArgs = process.platform === 'win32' ? ['--use-angle=d3d11'] : [];

mkdirSync(outDir, { recursive: true });
const server = await startServer(port, spikeDir);
const browser = await chromium.launch({ args: [...gpuArgs, '--enable-gpu', '--ignore-gpu-blocklist'] });
try {
  for (const id of ids) {
    const page = await browser.newPage({ viewport: { width: 780, height: 884 }, deviceScaleFactor: scale });
    await page.route('**/node_modules/pixi.js/dist/pixi.mjs', (route) =>
      route.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: pixiCode }),
    );
    const errors = [];
    page.on('pageerror', (e) => {
      console.error('PAGEERROR', e.message);
      errors.push(e.message);
    });
    page.on('console', (m) => {
      if (m.type() === 'error') {
        console.error('CONSOLE', m.text());
        errors.push(m.text());
      }
    });
    await page.goto(`http://${HOST}:${String(port)}/mock/outer.html?s=${id}`);
    await page.waitForFunction(
      () => document.getElementById('f')?.contentDocument?.documentElement?.dataset.done === 'true',
      null,
      { timeout: 30000 },
    );
    await page.screenshot({ path: path.join(outDir, `${id}.jpg`), type: 'jpeg', quality });
    console.log(id, 'ok', errors.join(' | '));
    await page.close();
  }
} finally {
  await browser.close();
  server.close();
}
