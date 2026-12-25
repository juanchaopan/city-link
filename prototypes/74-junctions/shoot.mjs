// 出图：node shoot.mjs <输出目录> [页面…]。要先在 spikes/art-direction 里装好依赖。
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './serve.mjs';

const ALL_PAGES = ['shapes', 'detail', 'phone', 'slope', 'cycle', 'ui'];
const here = path.dirname(fileURLToPath(import.meta.url));
const { chromium } = createRequire(path.join(here, '../../spikes/art-direction/package.json'))('playwright');

/** 视口收到和内容一样大，图里没有空白边。 */
async function shoot(browser, url, file) {
  const page = await browser.newPage({ deviceScaleFactor: 2 });
  page.on('pageerror', (error) => console.error(url, error.stack));
  await page.goto(url);
  await page.waitForSelector('html[data-ready="true"]', { state: 'attached', timeout: 15000 });
  const [width, height] = await page.evaluate(() => [document.body.offsetWidth, document.body.offsetHeight]);
  await page.setViewportSize({ width, height });
  await page.screenshot({ path: file });
  await page.close();
}

const [outDir, ...picked] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const server = await startServer(here);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  for (const name of picked.length ? picked : ALL_PAGES) {
    await shoot(browser, `http://localhost:${server.address().port}/index.html?page=${name}`, path.join(outDir, `${name}.png`));
  }
} finally {
  await browser.close();
  server.close();
}
