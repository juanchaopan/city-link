// 出整体效果图：node scripts/overall.js <输出目录> <地图边长>
// 城市只生成一次，推近镜头截两张：游戏视角和街道视角。
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { startServer } from './serve.js';

const VIEWS = [
  { name: 'city-game', zoom: 0.42 },
  { name: 'city-street', zoom: 0.9 },
];
const SETTLE_MS = 3000;
const WARM_STEPS = 400;
const LOAD_TIMEOUT_MS = 120000;

const outDir = process.argv[2] ?? 'out/overall';
const size = Number(process.argv[3] ?? 64);
const port = 4300 + size;
mkdirSync(outDir, { recursive: true });
const server = await startServer(port);
const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--use-angle=d3d11', '--enable-gpu', '--ignore-gpu-blocklist'],
});
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3 });
  page.on('pageerror', (error) => console.error(error.message));
  const url = `http://localhost:${port}/web/play.html?n=${size}&controls=0&cars=150&zoom=${VIEWS[0].zoom}&warm=${WARM_STEPS}`;
  await page.goto(url, { timeout: LOAD_TIMEOUT_MS });
  await page.waitForSelector('html[data-ready="true"]', { state: 'attached', timeout: LOAD_TIMEOUT_MS });
  for (const { name, zoom } of VIEWS) {
    await page.evaluate((value) => window.setZoom(value), zoom);
    await page.waitForTimeout(SETTLE_MS);
    await page.screenshot({ path: path.join(outDir, `${name}-${size}.jpg`), type: 'jpeg', quality: 88 });
  }
} finally {
  await browser.close();
  server.close();
}
