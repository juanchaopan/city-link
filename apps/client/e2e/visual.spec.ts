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
  'D1-rail-locked',
  'D1-transit',
  'D1-transit-limit',
  'D9-bus',
  'D9-rail',
  'D11',
  'D11-station',
  'D11-slope',
  'D11-no-money',
  'D13',
  'D14',
  'D14-invalid',
  'E3-jam',
  'E5',
  'E9',
  'E9-hold',
  'E9-suspended',
  'E12-rail',
  'E12-freight',
  'E12-passenger',
  'F1',
  'F1-small',
  'F1-transit',
  'F1-freight',
  'F8',
  'city-traffic',
  'city-rail-overpass',
  'city-rail-overpass-far',
  'city-metro-station',
  'city-metro-station-far',
  'D3-roundabout',
  'D3-roundabout-unfit',
  'D3-on-roundabout',
  'D7-junction',
  'D8-junction',
  'E8-buildings',
  'E8-unfit',
  'E8-roundabout',
  'E8-no-money',
  'F1-roundabout',
  'F1-roundabout-bus',
  'road-shapes-1',
  'road-shapes-2',
  'road-detail',
  'road-cycle',
  'road-slope',
  'road-zoom',
  'C1',
  'C1a',
  'C1b',
  'C2',
  'C2a',
  'C2b',
  'C5',
  'C5-mid',
  'B3-0',
  'B3-45',
  'B3-80',
  'B3',
  'B3b',
  'H1',
  'H1-empty',
  'H2',
  'B4',
  'city-level-glow',
  'D1b',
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
