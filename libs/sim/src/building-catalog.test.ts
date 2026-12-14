import { describe, expect, it } from 'vitest';
import {
  BUILDING_CATEGORIES,
  BUILDING_CATEGORY_MAP,
  deriveBuildingSeed,
  FOOD_FACTORY_VARIETY_NAMES,
  formatExportSupplyKey,
  getBuildingCategorySpec,
  getBuildingVarietyName,
  getCategoryMarketKey,
  getCategoryMaxStars,
  getCategoryMinStars,
  getCategoryPollutionLevel,
  getVarietiesForBuilding,
  isCategoryForBuildingType,
  isFoodFactoryVariety,
  isMallCategory,
  isOfficeCategory,
  isValidBuildingCategory,
  listCategoriesByBuildingType,
  pickBuildingVariantAndStyle,
  RESIDENTIAL_VARIETIES,
} from './building-catalog';
import { TERRAIN_MINERAL } from './terrain-view';

describe('building-catalog (22 categories)', () => {
  it('完整包含 22 个建筑类别（1 住宅 + 6 商业 + 5 工业 + 10 农业）且 ID 唯一', () => {
    expect(BUILDING_CATEGORIES).toHaveLength(22);
    expect(BUILDING_CATEGORY_MAP.size).toBe(22);
    expect(listCategoriesByBuildingType('residential')).toHaveLength(1);
    expect(listCategoriesByBuildingType('commercial')).toHaveLength(6);
    expect(listCategoriesByBuildingType('industrial')).toHaveLength(5);
    expect(listCategoriesByBuildingType('agricultural')).toHaveLength(10);

    for (const spec of BUILDING_CATEGORIES) {
      expect(isValidBuildingCategory(spec.id)).toBe(true);
      expect(isCategoryForBuildingType(spec.buildingType, spec.id)).toBe(true);
      expect(getBuildingCategorySpec(spec.id)).toBe(spec);
      expect(spec.varieties.length).toBeGreaterThan(0);
    }

    expect(isValidBuildingCategory('unknown_cat')).toBe(false);
    expect(isCategoryForBuildingType('industrial', 'retail')).toBe(false);
    expect(isCategoryForBuildingType('commercial', 'grain')).toBe(false);
  });

  it('正确划分商业商场 4 类与办公 2 类、出口市场键映射与污染档位', () => {
    for (const mall of ['retail', 'dining', 'lifeService', 'hospitality']) {
      expect(isMallCategory(mall)).toBe(true);
      expect(isOfficeCategory(mall)).toBe(false);
      expect(getCategoryMarketKey(mall)).toBeNull();
      expect(getCategoryPollutionLevel(mall)).toBe('none');
    }

    for (const office of ['businessService', 'fintech']) {
      expect(isMallCategory(office)).toBe(false);
      expect(isOfficeCategory(office)).toBe(true);
      expect(getCategoryMarketKey(office)).toBe('officeService');
      expect(getCategoryPollutionLevel(office)).toBe('none');
    }

    expect(getCategoryMarketKey('residential')).toBeNull();
    expect(getCategoryMarketKey('mineral')).toBe('mineral');
    expect(getCategoryMarketKey('buildingMaterial')).toBe('buildingMaterial');
    expect(getCategoryMarketKey('industrialGood')).toBe('industrialGood');
    expect(getCategoryMarketKey('consumerGood')).toBe('consumerGood');
    expect(getCategoryMarketKey('highTech')).toBe('highTech');
    expect(formatExportSupplyKey('officeService', 3)).toBe('officeService:3');
    expect(formatExportSupplyKey('agriculture', 1)).toBe('agriculture:1');

    expect(getCategoryPollutionLevel('mineral')).toBe('heavy');
    expect(getCategoryPollutionLevel('buildingMaterial')).toBe('heavy');
    expect(getCategoryPollutionLevel('industrialGood')).toBe('medium');
    expect(getCategoryPollutionLevel('consumerGood')).toBe('light');
    expect(getCategoryPollutionLevel('highTech')).toBe('none');
    expect(getCategoryPollutionLevel('livestock')).toBe('light');
    expect(getCategoryPollutionLevel('grain')).toBe('none');

    for (const agri of listCategoriesByBuildingType('agricultural')) {
      expect(getCategoryMarketKey(agri.id)).toBe('agriculture');
    }
  });

  it('星级上下限与农业科技园 3★ 标记严格匹配 catalog.md', () => {
    expect(getCategoryMinStars('hospitality')).toBe(2);
    expect(getCategoryMaxStars('hospitality')).toBe(4);
    expect(getCategoryMinStars('fintech')).toBe(3);
    expect(getCategoryMaxStars('fintech')).toBe(4);
    expect(getCategoryMinStars('industrialGood')).toBe(2);
    expect(getCategoryMaxStars('industrialGood')).toBe(3);
    expect(getCategoryMinStars('highTech')).toBe(3);
    expect(getCategoryMaxStars('highTech')).toBe(4);
    expect(getCategoryMinStars('greenhouse')).toBe(2);
    expect(getCategoryMaxStars('greenhouse', false)).toBe(2);
    expect(getCategoryMaxStars('greenhouse', true)).toBe(3);

    // 农业科技园后能到 3★ 的 6 类 vs 不能的 4 类
    const canStar3 = ['grain', 'orchard', 'tea', 'cashCrop', 'pasture', 'greenhouse'];
    const cannotStar3 = ['vegetable', 'livestock', 'aquaculture', 'forestry'];
    for (const id of canStar3) {
      expect(getBuildingCategorySpec(id)?.agriTechParkCanReachStar3).toBe(true);
      expect(getCategoryMaxStars(id, true)).toBe(3);
    }
    for (const id of cannotStar3) {
      expect(getBuildingCategorySpec(id)?.agriTechParkCanReachStar3).toBe(false);
      expect(getCategoryMaxStars(id, true)).toBe(getCategoryMaxStars(id, false));
      expect(getCategoryMaxStars(id, true)).toBeLessThanOrEqual(2);
    }
    expect(getCategoryMaxStars('grain', false)).toBe(1);
    expect(getCategoryMaxStars('grain', true)).toBe(3);
  });

  it('品种名称表按住宅密度×高低星、商业分星级与消费品 1★/2★+ 精确返回', () => {
    expect(getVarietiesForBuilding('residential', 'low', 1)).toEqual(
      RESIDENTIAL_VARIETIES.low.lowStars,
    );
    expect(getVarietiesForBuilding('residential', 'low', 3)).toEqual(
      RESIDENTIAL_VARIETIES.low.highStars,
    );
    expect(getVarietiesForBuilding('residential', 'medium', 2)).toEqual(
      RESIDENTIAL_VARIETIES.medium.lowStars,
    );
    expect(getVarietiesForBuilding('residential', 'medium', 4)).toEqual(
      RESIDENTIAL_VARIETIES.medium.highStars,
    );
    expect(getVarietiesForBuilding('residential', 'high', 1)).toEqual(['高层住宅', '安置小区']);
    expect(getVarietiesForBuilding('residential', 'high', 4)).toEqual([
      '豪华公寓',
      '江景塔楼',
      '顶层复式',
    ]);

    expect(getVarietiesForBuilding('retail', 'low', 1)).toContain('便利店');
    expect(getVarietiesForBuilding('retail', 'low', 2)).toContain('花卉市场');
    expect(getVarietiesForBuilding('consumerGood', 'low', 1)).toEqual([
      '粮油加工坊',
      '小作坊',
      '手工作坊',
    ]);
    expect(getVarietiesForBuilding('consumerGood', 'low', 2)).toContain('面粉厂');
    expect(getVarietiesForBuilding('consumerGood', 'low', 4)).toContain('玩具厂');

    expect(isFoodFactoryVariety('consumerGood', 'low', 1, 0)).toBe(true); // 粮油加工坊
    expect(isFoodFactoryVariety('consumerGood', 'low', 1, 1)).toBe(false); // 小作坊
    expect(isFoodFactoryVariety('consumerGood', 'low', 2, 0)).toBe(true); // 面粉厂
    expect(isFoodFactoryVariety('consumerGood', 'low', 2, 12)).toBe(false); // 玩具厂
    expect(FOOD_FACTORY_VARIETY_NAMES.has('乳品厂')).toBe(true);
    expect(getBuildingVarietyName('grain', 'low', 1, 0)).toBe('稻田');
  });

  it('确定性品种与造型挑选对相同输入恒定一致，并支持矿产按地形矿种映射品种', () => {
    const a = pickBuildingVariantAndStyle({
      citySeed: 12345,
      buildingId: 77,
      growthCount: 1,
      category: 'residential',
      density: 'high',
      stars: 4,
    });
    const b = pickBuildingVariantAndStyle({
      citySeed: 12345,
      buildingId: 77,
      growthCount: 1,
      category: 'residential',
      density: 'high',
      stars: 4,
    });
    const c = pickBuildingVariantAndStyle({
      citySeed: 12345,
      buildingId: 77,
      growthCount: 2,
      category: 'residential',
      density: 'high',
      stars: 4,
    });
    expect(a).toEqual(b);
    expect(a.styleSeed).not.toBe(c.styleSeed);
    expect(deriveBuildingSeed(1, 2, 0)).not.toBe(deriveBuildingSeed(1, 3, 0));

    const coalMine = pickBuildingVariantAndStyle({
      citySeed: 99,
      buildingId: 10,
      growthCount: 0,
      category: 'mineral',
      density: 'low',
      stars: 1,
      terrainMineral: TERRAIN_MINERAL.COAL,
    });
    expect(coalMine.varietyName).toBe('煤矿');

    const rareMine = pickBuildingVariantAndStyle({
      citySeed: 99,
      buildingId: 10,
      growthCount: 0,
      category: 'mineral',
      density: 'low',
      stars: 2,
      terrainMineral: TERRAIN_MINERAL.RARE,
    });
    expect(rareMine.varietyName).toBe('稀土矿');
  });
});
