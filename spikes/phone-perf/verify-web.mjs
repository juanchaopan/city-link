/**
 * 本地桌面 Chrome 冒烟验证：自动运行网页版探针全套流程，确认零报错、画面正常、
 * 6/6 金标准哈希与 Node 一致、Worker 往返正常，并保存预览截图与基线报告。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require(path.resolve('apps/client/node_modules/@playwright/test'));

const WEB_DIR = path.resolve('spikes/phone-perf/dist/web');
const OUT_DIR = path.resolve('spikes/phone-perf/out');
mkdirSync(OUT_DIR, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/favicon.ico') {
    res.writeHead(204);
    res.end();
    return;
  }
  const fileName = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const fullPath = path.join(WEB_DIR, fileName);
  try {
    const data = readFileSync(fullPath);
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not found');
  }
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const url = `http://127.0.0.1:${String(port)}/`;

const browser = await chromium.launch({
  executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  headless: true,
  args: ['--use-gl=angle', '--use-angle=d3d11', '--enable-webgl', '--ignore-gpu-blocklist'],
});

const errors = [];
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__PROBE_API__), { timeout: 30_000 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT_DIR, 'probe-initial.png') });

  const report = await page.evaluate(() => window.__PROBE_API__.runFull(2500));
  await page.waitForTimeout(200);
  await page.screenshot({ path: path.join(OUT_DIR, 'probe-after.png') });

  writeFileSync(
    path.join(OUT_DIR, 'desktop-chrome-smoke.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  console.log('VERDICTS:', JSON.stringify(report.verdictSummary, null, 2));
  console.log('RENDER:', JSON.stringify(report.render?.scenarios, null, 2));
  console.log('WORKER:', JSON.stringify(report.worker, null, 2));
  console.log('ERRORS:', errors.length);
  if (errors.length > 0) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  server.close();
}
