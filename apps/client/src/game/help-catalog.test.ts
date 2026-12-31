import {
  BALANCE_CONFIG_V1,
  createCitySimState,
  LEVEL_UNLOCK_CATALOG,
  REWARD_BUILDINGS_V1,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { BUILD_CATEGORIES, buildCatalogSnapshot } from './build-catalog';
import {
  getHelpPage,
  HELP_CATALOG,
  HELP_PAGE_ORDER,
  type HelpPageId,
  resolveHelpPageForBuildTool,
  resolveHelpPageForUnlockItem,
} from './help-catalog';

describe('J4 12 页帮助系统目录与入口映射', () => {
  it('包含完整 12 页，每页有精确 3 条无阿拉伯数字的步骤且相关页跳转全部有效且不自指', () => {
    expect(HELP_PAGE_ORDER).toHaveLength(12);
    expect(HELP_CATALOG).toHaveLength(12);

    const validIds = new Set<HelpPageId>(HELP_PAGE_ORDER);
    for (const id of HELP_PAGE_ORDER) {
      const page = getHelpPage(id);
      expect(page.id).toBe(id);
      expect(page.diagramKind).toBe(id);
      expect(page.title.trim().length).toBeGreaterThan(0);
      expect(page.steps).toHaveLength(3);

      for (const step of page.steps) {
        expect(step.icon.trim().length).toBeGreaterThan(0);
        expect(step.text.trim().length).toBeGreaterThan(0);
        // 设计要求 J4 帮助页不写具体数值
        expect(step.text).not.toMatch(/\d/);
      }

      expect(page.relatedIds.length).toBeGreaterThan(0);
      for (const rel of page.relatedIds) {
        expect(validIds.has(rel)).toBe(true);
        expect(rel).not.toBe(id);
      }
    }
  });

  it('建造托盘全部分类、全部卡片与工具（含全部 30 座奖励建筑）都映射到精确帮助页', () => {
    const validIds = new Set<HelpPageId>(HELP_PAGE_ORDER);
    for (const cat of BUILD_CATEGORIES) {
      const resolved = resolveHelpPageForBuildTool(cat.id);
      expect(validIds.has(resolved)).toBe(true);
    }

    const state = createCitySimState({ level: 10, money: 99_999_999 });
    for (const climate of ['cold', 'temperate', 'hot'] as const) {
      const snapshot = buildCatalogSnapshot(state, climate, BALANCE_CONFIG_V1, 0, true);
      for (const item of snapshot.items) {
        const byId = resolveHelpPageForBuildTool(item.id);
        expect(validIds.has(byId)).toBe(true);
        if (item.activeTool) {
          const byTool = resolveHelpPageForBuildTool(item.activeTool);
          expect(validIds.has(byTool)).toBe(true);
          expect(byTool).toBe(byId);
        }
      }
    }

    // 精确校验关键建造卡片映射（严格对齐设计 1.5 节）
    expect(resolveHelpPageForBuildTool('two_lane')).toBe('roads');
    expect(resolveHelpPageForBuildTool('four_lane')).toBe('roads');
    expect(resolveHelpPageForBuildTool('clear_forest')).toBe('roads');
    expect(resolveHelpPageForBuildTool('highway')).toBe('highways');
    expect(resolveHelpPageForBuildTool('rail_track')).toBe('rail');
    expect(resolveHelpPageForBuildTool('rail_freight_station')).toBe('rail');
    expect(resolveHelpPageForBuildTool('rail_passenger_station')).toBe('rail');
    expect(resolveHelpPageForBuildTool('zone_residential')).toBe('zones');
    expect(resolveHelpPageForBuildTool('park')).toBe('zones');
    expect(resolveHelpPageForBuildTool('police_station')).toBe('services');
    expect(resolveHelpPageForBuildTool('waste_land')).toBe('services');
    expect(resolveHelpPageForBuildTool('water_plant_3')).toBe('utilities');
    expect(resolveHelpPageForBuildTool('gas_plant_2')).toBe('utilities');
    expect(resolveHelpPageForBuildTool('bus_line')).toBe('transit');
    expect(resolveHelpPageForBuildTool('metro_line')).toBe('transit');
    expect(resolveHelpPageForBuildTool('river_port')).toBe('waterway');
    expect(resolveHelpPageForBuildTool('domestic_airport')).toBe('air_port');
    expect(resolveHelpPageForBuildTool('international_airport')).toBe('air_port');
    expect(resolveHelpPageForBuildTool('international_port')).toBe('air_port');
    for (const reward of REWARD_BUILDINGS_V1) {
      expect(resolveHelpPageForBuildTool(reward.id)).toBe('rewards');
      expect(resolveHelpPageForBuildTool(`reward:${reward.id}`)).toBe('rewards');
    }
  });

  it('C5 等级解锁目录全部条目及别名都映射到精确帮助页', () => {
    const validIds = new Set<HelpPageId>(HELP_PAGE_ORDER);
    for (const item of LEVEL_UNLOCK_CATALOG) {
      const pageId = resolveHelpPageForUnlockItem(item.id);
      expect(validIds.has(pageId)).toBe(true);
      if (item.aliases) {
        for (const alias of item.aliases) {
          expect(resolveHelpPageForUnlockItem(alias)).toBe(pageId);
        }
      }
    }

    expect(resolveHelpPageForUnlockItem('two_lane')).toBe('roads');
    expect(resolveHelpPageForUnlockItem('density_medium')).toBe('zones');
    expect(resolveHelpPageForUnlockItem('star_2')).toBe('zones');
    expect(resolveHelpPageForUnlockItem('park')).toBe('zones');
    expect(resolveHelpPageForUnlockItem('waste_site')).toBe('services');
    expect(resolveHelpPageForUnlockItem('elementarySchool')).toBe('services');
    expect(resolveHelpPageForUnlockItem('utility_tier_2')).toBe('utilities');
    expect(resolveHelpPageForUnlockItem('bus')).toBe('transit');
    expect(resolveHelpPageForUnlockItem('metroStation')).toBe('transit');
    expect(resolveHelpPageForUnlockItem('rail')).toBe('rail');
    expect(resolveHelpPageForUnlockItem('highway')).toBe('highways');
    expect(resolveHelpPageForUnlockItem('interchange')).toBe('highways');
    expect(resolveHelpPageForUnlockItem('riverPort')).toBe('waterway');
    expect(resolveHelpPageForUnlockItem('domesticAirport')).toBe('air_port');
    expect(resolveHelpPageForUnlockItem('internationalPort')).toBe('air_port');
    expect(resolveHelpPageForUnlockItem('city_hall')).toBe('rewards');
  });
});
