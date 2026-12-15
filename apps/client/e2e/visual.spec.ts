import { expect, test, type Page } from '@playwright/test';

const FIXED_BOOT_TIME = new Date('2026-11-01T12:00:00+08:00');

const GALLERY_SCREENS = [
  'L1',
  'L2',
  'A1',
  'A1b',
  'A2',
  'N1',
  'city',
  'G4',
  'S1',
  'S4',
  'n2-optional',
  'n2-required',
  'n3-maintenance',
  'city-sync-pending',
  'D1',
  'D2',
  'D3',
  'D4',
  'D7',
  'D8',
  'D9',
  'D12',
  'D15',
  'E3',
  'E8',
  'D5',
  'E1',
  'E2',
  'E6',
  'E12-zone',
  'C3',
  'F4',
  'F4a',
  'F4b',
  'D2b',
  'D6',
  'C4',
  'E4',
  'E7',
  'E11',
  'E12-park',
  'E12-waste',
  'F0',
  'F2',
  'F2a',
  'F2b',
  'F3',
  'F5',
  'F6',
] as const;

async function open(page: Page, path: string) {
  await page.goto(path);
  await page.locator('html[data-ready="true"]').waitFor({ state: 'attached' });
}

test('进入游戏的画面和基准截图一致', async ({ page }) => {
  await page.clock.setFixedTime(FIXED_BOOT_TIME);
  await open(page, '/');
  await expect(page.locator('canvas')).toHaveScreenshot('home.png');
});

test('效果页总览和基准截图一致', async ({ page }) => {
  await page.clock.setFixedTime(FIXED_BOOT_TIME);
  await open(page, '/gallery.html');
  await expect(page.locator('canvas')).toHaveScreenshot('gallery.png');
});

for (const screen of GALLERY_SCREENS) {
  test(`效果页 ${screen} 与基准截图一致`, async ({ page }) => {
    await page.clock.setFixedTime(FIXED_BOOT_TIME);
    await open(page, `/gallery.html?screen=${screen}`);
    await expect(page.locator('canvas')).toHaveScreenshot(`screen-${screen}.png`);
  });
}
