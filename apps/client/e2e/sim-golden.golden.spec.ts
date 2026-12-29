import { EXPECTED_SIM_GOLDEN_HASH, type SimGoldenSuiteResult } from '@city-link/sim';
import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    __runSimGoldenSuite?: () => SimGoldenSuiteResult;
  }
}

/** 必须在每个引擎里都跑到的用例。 */
const REQUIRED_CASES = [
  'case17_border_rules_connectivity_deadline',
  'case18_region_settlement_freight_save_v7',
  'case19_offline_catch_up',
];

test('跨引擎共用模拟金标准哈希与锁定基线逐位一致', async ({ page }) => {
  await page.goto('/gallery.html?screen=city');
  await page.locator('html[data-ready="true"]').waitFor({ state: 'attached' });

  const result = await page.evaluate(() => {
    if (typeof window.__runSimGoldenSuite !== 'function') {
      throw new Error('效果页未暴露 window.__runSimGoldenSuite');
    }
    return window.__runSimGoldenSuite();
  });

  expect(result.cases).toHaveLength(19);
  expect(result.cases.map(({ name }) => name)).toEqual(expect.arrayContaining(REQUIRED_CASES));
  for (const item of result.cases) {
    expect(item.name.length).toBeGreaterThan(0);
    expect(item.hash).toMatch(/^[0-9a-f]{64}$/);
  }
  expect(result.overallHash).toBe(EXPECTED_SIM_GOLDEN_HASH);
});
