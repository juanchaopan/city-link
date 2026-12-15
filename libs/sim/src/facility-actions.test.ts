import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  cancelFacilityConstruction,
  commitFacilityBrush,
  commitFacilityDemolish,
  commitPlaceFacility,
  previewFacilityBrush,
  previewFacilityDemolish,
  previewPlaceFacility,
  setPublicServiceBudget,
  undoFacilityAction,
} from './facility-actions';
import { mulDivCeil, mulDivFloor } from './fixed-math';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  isForestCleared,
  SIM_MAP_SIZE,
  upsertBuilding,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function createFlatTerrain(height = 1, size = SIM_MAP_SIZE): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1)).fill(height);
  const surface = new Uint8Array(size * size).fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function addResBuilding(
  state: ReturnType<typeof createCitySimState>,
  opts: { id: number; anchorX: number; anchorY: number; doorRoadId: number; pop?: number },
): void {
  upsertBuilding(state, {
    id: opts.id,
    type: 'residential',
    anchorX: opts.anchorX,
    anchorY: opts.anchorY,
    width: 2,
    depth: 2,
    doorRoadId: opts.doorRoadId,
    category: 'residential',
    variant: 0,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [opts.pop ?? 16, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  });
}

describe('facility-actions', () => {
  it('放置公共服务与奖励建筑：校验等级、气候、唯一性、森林清林、120s 压楼征收与 10s 全额撤销', () => {
    const terrain = createFlatTerrain(1);
    const state = createCitySimState({ level: 1, money: 50_000_000 });

    // Lv1 放派出所（Lv2 解锁）被拒
    expect(
      previewPlaceFacility(state, terrain, {
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 10,
        anchorY: 10,
        cityClimate: 'temperate',
      }),
    ).toMatchObject({ valid: false, errorCode: 'LEVEL_LOCKED' });

    // 升到 Lv6 校验气候互斥（温和城不能造寒冷冰雪大世界）
    state.level = 6;
    expect(
      previewPlaceFacility(state, terrain, {
        kind: 'reward_building',
        subtype: 'ice_world',
        anchorX: 10,
        anchorY: 10,
        cityClimate: 'temperate',
      }),
    ).toMatchObject({ valid: false, errorCode: 'CLIMATE_LOCKED' });

    // 在 (10,10..11,11) 放森林 + 压旧楼：计入清林费与 120s 征收工期
    terrain.surface[tileIndexOf(10, 10)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 10)] = TERRAIN_SURFACE.FOREST;
    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(10, 12), tileIndexOf(11, 12), tileIndexOf(12, 12)],
    });
    addResBuilding(state, { id: 50, anchorX: 10, anchorY: 10, doorRoadId: roadId, pop: 20 });

    const preview = previewPlaceFacility(state, terrain, {
      kind: 'public_service',
      subtype: 'policeStation',
      anchorX: 10,
      anchorY: 10,
      cityClimate: 'temperate',
    });
    expect(preview.valid).toBe(true);
    expect(preview.connectedToRoad).toBe(true);
    expect(preview.clearedForestTiles).toHaveLength(2);
    expect(preview.expropriatedBuildingIds).toEqual([50]);
    expect(preview.expropriatedAffectedCount).toBe(20);
    expect(preview.forestCost).toBe(2 * BALANCE_CONFIG_V1.money.clearForestPerTile);
    expect(preview.totalCost).toBe(
      BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost +
        2 * BALANCE_CONFIG_V1.money.clearForestPerTile,
    );
    // 派出所 30s + 清林 6s = 36s，被 120s 征收搬空拉满到 120s
    expect(preview.totalDurationSec).toBe(120);

    const moneyBefore = state.money;
    const committed = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 10,
        anchorY: 10,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;

    expect(state.money).toBe(moneyBefore - preview.totalCost);
    expect(state.buildings.get(50)?.status).toBe('vacating');
    expect(isForestCleared(state, tileIndexOf(10, 10))).toBe(true);
    expect(state.facilities.get(committed.facilityId)?.finishAt).toBe(121_000);

    // 10s 内全额撤销恢复资金、建筑、森林并移除设施与工程
    const undone = undoFacilityAction(state, committed.undoRecord, 11_000);
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    expect(undone.refunded).toBe(preview.totalCost);
    expect(state.money).toBe(moneyBefore);
    expect(state.buildings.get(50)?.status).toBe('active');
    expect(isForestCleared(state, tileIndexOf(10, 10))).toBe(false);
    expect(state.facilities.has(committed.facilityId)).toBe(false);
    expect(state.constructions.has(committed.constructionId)).toBe(false);

    // 中央公园禁止征收（压楼直接拒绝）
    expect(
      previewPlaceFacility(state, terrain, {
        kind: 'reward_building',
        subtype: 'central_park',
        anchorX: 8,
        anchorY: 8,
        cityClimate: 'temperate',
      }),
    ).toMatchObject({ valid: false, errorCode: 'CENTRAL_PARK_NEEDS_EMPTY_LAND' });

    // 奖励建筑唯一性（同城最多 1 座）
    const r1 = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 40,
        anchorY: 40,
        cityClimate: 'temperate',
      },
      2_000,
    );
    expect(r1.ok).toBe(true);
    expect(
      previewPlaceFacility(state, terrain, {
        kind: 'reward_building',
        subtype: 'city_hall',
        anchorX: 50,
        anchorY: 50,
        cityClimate: 'temperate',
      }),
    ).toMatchObject({ valid: false, errorCode: 'REWARD_ALREADY_BUILT' });
  });

  it('公园与垃圾处理用地矩形刷子过滤非法格、创建单源 SyncFacilityObject 且绝不写 zonePatches', () => {
    const terrain = createFlatTerrain(1);
    const state = createCitySimState({ level: 4, money: 5_000_000 });
    // 在 4×2 选区 (20..23, 20..21) 中放 1 格水面与 1 格道路
    terrain.surface[tileIndexOf(21, 20)] = TERRAIN_SURFACE.LAKE;
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(22, 20), tileIndexOf(22, 19)],
    });

    const preview = previewFacilityBrush(state, terrain, {
      kind: 'park',
      rect: { x0: 20, y0: 20, x1: 23, y1: 21 },
    });
    expect(preview.valid).toBe(true);
    expect(preview.validTiles).toHaveLength(6);
    expect(preview.excludedTiles).toHaveLength(2);
    expect(preview.facilityCost).toBe(6 * BALANCE_CONFIG_V1.money.zoning.park.buildCost);

    const res = commitFacilityBrush(
      state,
      terrain,
      { kind: 'park', rect: { x0: 20, y0: 20, x1: 23, y1: 21 } },
      5_000,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    // 单源存储：对象层写入 park，zonePatches 保持空白
    expect(state.zonePatches).toEqual([]);
    expect(res.facilityIds.length).toBeGreaterThanOrEqual(1);
    let totalFacilityTiles = 0;
    for (const id of res.facilityIds) {
      const f = state.facilities.get(id);
      expect(f?.kind).toBe('park');
      totalFacilityTiles += (f?.width ?? 0) * (f?.depth ?? 0);
    }
    expect(totalFacilityTiles).toBe(6);

    // 垃圾处理用地（Lv2 解锁）同样仅写对象层
    const wasteRes = commitFacilityBrush(
      state,
      terrain,
      { kind: 'waste_site', rect: { x0: 30, y0: 30, x1: 31, y1: 31 } },
      6_000,
    );
    expect(wasteRes.ok).toBe(true);
    expect(state.zonePatches).toEqual([]);
  });

  it('水电燃气厂换等级（升补差价按比例算工期）+ 工地取消按剩余比例退款并精确还原', () => {
    const terrain = createFlatTerrain(1); // 高度 1，满足风电丘陵条件
    const state = createCitySimState({ level: 6, money: 50_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    // 先建 Lv1 火电厂 (2×2) 并推进完工
    const built = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    scheduler.tick(state, 31_000);
    expect(state.facilities.get(built.facilityId)?.status).toBe('active');

    // 同种升级：火电 Lv1 (300_000) -> 火电 Lv2 (2_000_000, 300s)
    const upPreview = previewPlaceFacility(state, terrain, {
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 2,
      anchorX: 20,
      anchorY: 20,
      cityClimate: 'temperate',
    });
    expect(upPreview.valid).toBe(true);
    expect(upPreview.mode).toBe('upgrade_level');
    expect(upPreview.facilityCost).toBe(1_700_000);
    expect(upPreview.baseDurationSec).toBe(mulDivCeil(300, 1_700_000, 2_000_000));

    terrain.surface[tileIndexOf(22, 22)] = TERRAIN_SURFACE.FOREST;
    const upCommit = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 2,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      40_000,
    );
    expect(upCommit.ok).toBe(true);
    if (!upCommit.ok) return;

    // 升级期间旧厂保持 upgrading 且仍是 Lv1 2×2 照常用
    expect(state.facilities.get(built.facilityId)).toMatchObject({
      status: 'upgrading',
      level: 1,
      width: 2,
    });
    expect(state.pendingFacilityUpgrades.has(upCommit.constructionId)).toBe(true);
    expect(isForestCleared(state, tileIndexOf(22, 22))).toBe(true);

    // 超过 10 秒后取消工地：按剩余比例向下取整退款，旧厂恢复 active，且清空 pendingFacilityUpgrades
    const cancelAt = 40_000 + 100_000;
    const cRec = state.constructions.get(upCommit.constructionId);
    if (!cRec) throw new Error('expected construction');
    const expectedRefund = mulDivFloor(
      cRec.paid,
      cRec.finishAt - cancelAt,
      cRec.finishAt - cRec.startedAt,
    );
    const moneyBeforeCancel = state.money;
    const cancelled = cancelFacilityConstruction(state, upCommit.constructionId, cancelAt);
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.fullRefund).toBe(false);
    expect(cancelled.refunded).toBe(expectedRefund);
    expect(state.money).toBe(moneyBeforeCancel + expectedRefund);
    expect(state.facilities.get(built.facilityId)).toMatchObject({ status: 'active', level: 1 });
    expect(state.pendingFacilityUpgrades.size).toBe(0);
  });

  it('水电燃气厂换种类（全价全工期）与负资金下 0 元同种降级（禁止花钱新造）', () => {
    const terrain = createFlatTerrain(1);
    const state = createCitySimState({ level: 6, money: 50_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const built = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      1_000,
    );
    if (!built.ok) throw new Error('expected initial thermal plant');
    scheduler.tick(state, 31_000);

    // 换种类：火电 Lv1 换风电 Lv2（全价 4_200_000 + 300s 全工期）并推进完工
    const swapCommit = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'windPowerPlant',
        level: 2,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      200_000,
    );
    expect(swapCommit.ok).toBe(true);
    if (!swapCommit.ok) return;
    expect(swapCommit.preview.mode).toBe('replace_kind');
    expect(swapCommit.preview.facilityCost).toBe(4_200_000);
    expect(swapCommit.preview.baseDurationSec).toBe(300);

    scheduler.tick(state, 505_000);
    const swapped = state.facilities.get(built.facilityId);
    expect(swapped?.status).toBe('active');
    expect(swapped?.subtype).toBe('windPowerPlant');
    expect(swapped?.level).toBe(2);
    expect(swapped?.width).toBe(3);

    // 负资金下：禁止花钱新造，但允许 0 元同种降级（风电 Lv2 -> Lv1，0 元不退款，按新造 30s 工期）
    state.money = -50_000;
    expect(
      commitPlaceFacility(
        state,
        terrain,
        {
          kind: 'public_service',
          subtype: 'policeStation',
          anchorX: 60,
          anchorY: 60,
          cityClimate: 'temperate',
        },
        600_000,
      ),
    ).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_FUNDS' });

    const downCommit = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'utility_plant',
        subtype: 'windPowerPlant',
        level: 1,
        anchorX: 20,
        anchorY: 20,
        cityClimate: 'temperate',
      },
      600_000,
    );
    expect(downCommit.ok).toBe(true);
    if (!downCommit.ok) return;
    expect(downCommit.preview.mode).toBe('downgrade_level');
    expect(downCommit.preview.isDowngradeNoRefund).toBe(true);
    expect(downCommit.preview.totalCost).toBe(0);
    expect(downCommit.preview.baseDurationSec).toBe(30);
    expect(state.money).toBe(-50_000);

    scheduler.tick(state, 631_000);
    expect(state.facilities.get(built.facilityId)?.level).toBe(1);
    expect(state.facilities.get(built.facilityId)?.width).toBe(2);
  });

  it('推土机拆设施（负资金允许、预览受影响楼数与分区格、10s 窗可撤销、到期移除标脏）与负资金调预算', () => {
    const terrain = createFlatTerrain(1);
    const state = createCitySimState({ level: 4, money: 5_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 12),
        tileIndexOf(11, 12),
        tileIndexOf(12, 12),
        tileIndexOf(13, 12),
        tileIndexOf(14, 12),
      ],
    });
    addResBuilding(state, { id: 10, anchorX: 13, anchorY: 10, doorRoadId: roadId, pop: 24 });
    state.zoneGrid[tileIndexOf(15, 10)] = 1; // residential zone tile in coverage

    const placed = commitPlaceFacility(
      state,
      terrain,
      {
        kind: 'public_service',
        subtype: 'policeStation',
        anchorX: 10,
        anchorY: 10,
        cityClimate: 'temperate',
      },
      1_000,
    );
    expect(placed.ok).toBe(true);
    if (!placed.ok) return;
    scheduler.tick(state, 31_000);

    // 负资金下仍允许调预算与拆除
    state.money = -100_000;
    state.serviceCoverageDirty = false;
    const budgetRes = setPublicServiceBudget(state, 'police', 'high');
    expect(budgetRes.changed).toBe(true);
    expect(state.budgetByService.police).toBe('high');
    expect(state.serviceCoverageDirty).toBe(true);

    const demoPreview = previewFacilityDemolish(state, placed.facilityId);
    expect(demoPreview.valid).toBe(true);
    expect(demoPreview.canAfford).toBe(true);
    expect(demoPreview.impact?.affectedBuildingCount).toBe(1);
    expect(demoPreview.impact?.affectedPopulation).toBe(24);
    expect(demoPreview.impact?.affectedZoneTileCount).toBe(1);

    const demoCommit = commitFacilityDemolish(state, placed.facilityId, 40_000);
    expect(demoCommit.ok).toBe(true);
    if (!demoCommit.ok) return;
    expect(state.facilities.get(placed.facilityId)?.status).toBe('demolishing');

    // 10s 内撤销恢复 active
    const undoDemo = undoFacilityAction(state, demoCommit.undoRecord, 45_000);
    expect(undoDemo.ok).toBe(true);
    expect(state.facilities.get(placed.facilityId)?.status).toBe('active');

    // 再次拆除并放任 10s 到期移除
    const demo2 = commitFacilityDemolish(state, placed.facilityId, 50_000);
    expect(demo2.ok).toBe(true);
    if (!demo2.ok) return;
    state.serviceCoverageDirty = false;
    const finTick = scheduler.tick(state, 60_100);
    expect(state.facilities.has(placed.facilityId)).toBe(false);
    expect(state.serviceCoverageDirty).toBe(true);
    expect(finTick.events.some((e) => e.type === 'demolition_finalized')).toBe(true);
    // 预算保持 high 绝不自动降档
    expect(state.budgetByService.police).toBe('high');
  });
});
