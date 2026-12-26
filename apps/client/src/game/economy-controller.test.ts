import {
  addRoadSegment,
  appendHourlyLedgerEntry,
  BALANCE_CONFIG_V1,
  buildHourlyLedgerEntry,
  computeDailyTollCap,
  encodeTerrainSurfaceByte,
  getBankruptcyRedline,
  SIM_MAP_SIZE,
  type SimTerrainView,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import { createEconomyController, createPerSecondMoneyDisplay } from './economy-controller';

const BASE_TIME = 1_700_000_000_000;

function makeFlatTerrain(forestTiles: readonly number[] = []): SimTerrainView {
  const count = SIM_MAP_SIZE * SIM_MAP_SIZE;
  const heights = new Uint8Array(count).fill(60);
  const surface = new Uint8Array(count).fill(
    encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, false, TERRAIN_MINERAL.NONE),
  );
  for (const tile of forestTiles) {
    surface[tile] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, TERRAIN_MINERAL.NONE);
  }
  return { size: SIM_MAP_SIZE, heights, surface };
}

function placeStraightRoad(
  session: ReturnType<typeof createCitySimSession>,
  y: number,
  xStart: number,
  xEnd: number,
): number {
  const tiles: number[] = [];
  for (let x = xStart; x <= xEnd; x += 1) {
    tiles.push(tileIndexOf(x, y, SIM_MAP_SIZE));
  }
  const id = addRoadSegment(session.getState(), {
    grade: 'two_lane',
    elevated: false,
    tiles,
    status: 'active',
  });
  session.notifyStateMutated(tiles, BASE_TIME, { refreshDerived: true });
  return id;
}

describe('EconomyController 经济、税率、24h 账本、负资禁造与破产保护', () => {
  it('每秒平滑资金显示按 1000ms 步进线性逼近真实资金，并支持固定时间注入与瞬间收敛', () => {
    const display = createPerSecondMoneyDisplay(100_000, { stepMs: 1_000, smoothSteps: 3 });
    expect(display.getDisplayMoney()).toBe(100_000);

    // 资金增加 30,000 分：0ms 与 999ms 保持起始值，每满 1 秒线性前进 1/3
    expect(display.syncTarget(130_000, 1_000)).toBe(100_000);
    expect(display.tick(1_999)).toBe(100_000);
    expect(display.tick(2_000)).toBe(110_000);
    expect(display.tick(3_000)).toBe(120_000);
    expect(display.tick(4_000)).toBe(130_000);
    expect(display.tick(9_000)).toBe(130_000);

    // 过渡中途再次变目标，从当前展示值继续平滑，不回跳
    expect(display.syncTarget(100_000, 10_000)).toBe(130_000);
    expect(display.tick(11_000)).toBe(120_000);
    expect(display.syncTarget(150_000, 11_000)).toBe(120_000);
    expect(display.tick(12_000)).toBe(130_000);
    expect(display.snap(150_000)).toBe(150_000);
  });

  it('税率在市政厅启用前强制四类统一调整，市政厅建成连路后才允许按类分税并标脏同步', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, level: 2, money: 1_000_000 });
    const recordTaxByClassChange = vi.fn();
    const markDirty = vi.fn();
    const econ = createEconomyController({
      session,
      syncController: { recordTaxByClassChange },
      saveManager: { markDirty },
      now: () => BASE_TIME,
    });

    // 无市政厅：尝试单调 commercial='high'，强制四类统一为 high
    const beforeCityHall = econ.setTaxTier('commercial', 'high');
    expect(beforeCityHall.splitUnlocked).toBe(false);
    expect(beforeCityHall.changed).toBe(true);
    expect(beforeCityHall.affectedClasses).toEqual([
      'residential',
      'commercial',
      'industrial',
      'agricultural',
    ]);
    expect(beforeCityHall.effectiveTaxByClass).toEqual({
      residential: 'high',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    });
    expect(recordTaxByClassChange).toHaveBeenCalledTimes(1);
    expect(markDirty).not.toHaveBeenCalled();

    // 无 syncController 时回退调用 saveManager.markDirty 一次
    const fallbackMarkDirty = vi.fn();
    const econWithoutSync = createEconomyController({
      session,
      saveManager: { markDirty: fallbackMarkDirty },
      now: () => BASE_TIME,
    });
    expect(econWithoutSync.setTaxTier('all', 'normal').changed).toBe(true);
    expect(fallbackMarkDirty).toHaveBeenCalledTimes(1);
    expect(econ.setTaxTier('commercial', 'high').changed).toBe(true);
    expect(recordTaxByClassChange).toHaveBeenCalledTimes(2);

    // 放入在建市政厅（constructing）：依然不能分税
    placeStraightRoad(session, 20, 18, 26);
    upsertFacility(session.getState(), {
      id: 901,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 20,
      anchorY: 21,
      width: 3,
      depth: 3,
      status: 'constructing',
      startedAt: BASE_TIME,
      finishAt: BASE_TIME + 60_000,
    });
    session.notifyStateMutated(undefined, BASE_TIME, { refreshDerived: true });
    const whileBuilding = econ.setTaxTier('residential', 'low');
    expect(whileBuilding.splitUnlocked).toBe(false);
    expect(whileBuilding.effectiveTaxByClass.industrial).toBe('low');

    // 市政厅改为 active 且紧邻道路：允许分税
    upsertFacility(session.getState(), {
      id: 901,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 20,
      anchorY: 21,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: BASE_TIME,
      finishAt: BASE_TIME,
    });
    session.notifyStateMutated(undefined, BASE_TIME, { refreshDerived: true });
    const splitRes = econ.setTaxTier('industrial', 'high');
    expect(splitRes.splitUnlocked).toBe(true);
    expect(splitRes.changed).toBe(true);
    expect(splitRes.affectedClasses).toEqual(['industrial']);
    expect(splitRes.effectiveTaxByClass).toEqual({
      residential: 'low',
      commercial: 'low',
      industrial: 'high',
      agricultural: 'low',
    });

    // 重复设置同一档位：无变化、不重复标脏
    const noop = econ.setTaxTier('industrial', 'high');
    expect(noop.changed).toBe(false);
    expect(noop.affectedClasses).toEqual([]);
    expect(recordTaxByClassChange).toHaveBeenCalledTimes(4);
  });

  it('C1/C1a/C1b 24h 账本汇总、过小项合并为“其他”、过路费上限与 C2/C2a/C2b 地图着色查询', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, level: 1, money: 500_000 });
    const econ = createEconomyController({ session, now: () => BASE_TIME });

    // 1 级空城：无图表数据、空税类
    const emptyVm = econ.getEconomyViewModel(BASE_TIME);
    expect(emptyVm.hasChartData).toBe(false);
    expect(emptyVm.isLevel1EmptyView).toBe(true);
    expect(emptyVm.visibleTaxClasses).toEqual([]);
    expect(emptyVm.incomeSegments).toEqual([]);
    expect(emptyVm.expenseSegments).toEqual([]);
    expect(emptyVm.dailyTollCap).toBe(0);

    // 写入 25 条小时账本验证环形截断至 24 条，并构造极小占比项触发合并为“其他”
    const state = session.getState();
    for (let h = 1; h <= 25; h += 1) {
      appendHourlyLedgerEntry(
        state.recentHourlyLedger,
        buildHourlyLedgerEntry({
          gameHour: h,
          hourlyTaxByClass: {
            residential: 10_000,
            commercial: 5_000,
            industrial: 200, // ~1.3% < 5%
            agricultural: 100, // ~0.6% < 5%
          },
          toll: 0,
          hourlyMaintenance: {
            roads: 4_000,
            rail: 0,
            transit: 0,
            utilities: 2_000,
            publicServices: 100, // ~1.6% < 5%
            wasteAndPark: 50, // ~0.8% < 5%
            rewardBuildings: 0,
          },
          endMoney: 500_000 + h * 9_150,
        }),
      );
    }

    const vm = econ.getEconomyViewModel(BASE_TIME);
    expect(vm.hasChartData).toBe(true);
    expect(vm.hourlyHistory).toHaveLength(24);
    expect(vm.hourlyHistory[0]?.gameHour).toBe(2);
    expect(vm.hourlyHistory[23]?.gameHour).toBe(25);
    expect(vm.hourlyNetIncome).toBe(15_300 - 6_150);
    expect(vm.total24hIncome).toBe(24 * 15_300);
    expect(vm.total24hExpense).toBe(24 * 6_150);
    expect(vm.total24hNet).toBe(24 * (15_300 - 6_150));

    // 收入条合并 industrialTax + agriculturalTax 为“其他”
    const incomeOther = vm.incomeSegments.find((seg) => seg.key === 'other');
    expect(incomeOther).toMatchObject({
      label: '其他',
      amount: 24 * 300,
      mergedKeys: ['industrialTax', 'agriculturalTax'],
    });
    // 支出条合并 publicServices + wasteAndPark 为“其他”
    const expenseOther = vm.expenseSegments.find((seg) => seg.key === 'other');
    expect(expenseOther).toMatchObject({
      label: '其他',
      amount: 24 * 150,
      mergedKeys: ['publicServices', 'wasteAndPark'],
    });
    // 过路费每日上限严格复用 libs/sim computeDailyTollCap
    expect(vm.dailyTollCap).toBe(
      computeDailyTollCap(
        {
          residential: 24 * 10_000,
          commercial: 24 * 5_000,
          industrial: 24 * 200,
          agricultural: 24 * 100,
        },
        24_000,
        BALANCE_CONFIG_V1,
      ),
    );

    // C2 / C2a / C2b 地图着色查询
    const roadId = placeStraightRoad(session, 10, 10, 15);
    upsertBuilding(state, {
      id: 301,
      type: 'residential',
      anchorX: 10,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: roadId,
      category: 'apartment',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: BASE_TIME,
    });
    upsertBuilding(state, {
      id: 302,
      type: 'commercial',
      anchorX: 13,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: roadId,
      category: 'grocery',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [10, 0, 0, 0],
      status: 'active',
      statusSince: BASE_TIME,
    });
    state.jobAssignments = [
      {
        residentialId: 301,
        employerId: 302,
        edu: 0,
        count: 10,
        transitRatioBps: 0,
        commuteMinutes: 10,
      },
    ];
    state.localMarketSnapshot.buildingSolidStars.set(302, 1);
    state.localMarketSnapshot.buildingEffectiveStarBps.set(302, 10_000);

    const resOverlay = econ.getEconomyOverlayData('residentialTax');
    expect(resOverlay.kind).toBe('income_tax');
    expect(resOverlay.buildings).toHaveLength(1);
    expect(resOverlay.buildings[0]).toMatchObject({
      buildingId: 301,
      anchorX: 10,
      anchorY: 11,
      width: 2,
      depth: 2,
      intensityBps: 10_000,
    });
    expect(resOverlay.emptyMessage).toBeNull();
    // 未发生相关状态变更时复用同一缓存对象引用
    expect(econ.getEconomyOverlayData('residentialTax')).toBe(resOverlay);
    // 调税后缓存失效并重建
    econ.setTaxTier('all', 'high');
    expect(econ.getEconomyOverlayData('residentialTax')).not.toBe(resOverlay);

    const roadOverlay = econ.getEconomyOverlayData('roads');
    expect(roadOverlay.kind).toBe('maintenance');
    expect(roadOverlay.objects).toHaveLength(1);
    expect(roadOverlay.objects[0]).toMatchObject({
      objectType: 'road',
      objectId: roadId,
      category: 'roads',
    });
    expect(roadOverlay.objects[0]?.tiles).toHaveLength(6);

    const tollOverlay = econ.getEconomyOverlayData('toll');
    expect(tollOverlay.kind).toBe('toll');
    expect(tollOverlay.buildings).toEqual([]);
    expect(tollOverlay.objects).toEqual([]);
    expect(tollOverlay.emptyMessage).toBeTruthy();
  });

  it('资金为负时禁止一切收费建造/划区/清林，同时放行拆除、免费公交线、调税率与调预算', () => {
    const forestTile = tileIndexOf(30, 30, SIM_MAP_SIZE);
    const terrain = makeFlatTerrain([forestTile]);
    const session = createCitySimSession({ terrain, level: 4, money: 500_000 });
    // 先铺好一段正资产道路供后续测试免费公交线和拆除
    placeStraightRoad(session, 15, 10, 20);
    // 将资金置为负
    session.setMoney(-50_000);

    const build = createBuildController({ session, nowMs: () => BASE_TIME });
    const econ = createEconomyController({ session, now: () => BASE_TIME });
    expect(econ.canAffordAction(1)).toBe(false);
    expect(econ.canAffordAction(0)).toBe(true);

    // 1) 收费修路 -> 拒绝
    expect(build.selectTool('two_lane').ok).toBe(true);
    build.beginStroke(10, 25);
    build.updateStroke(14, 25);
    build.endStroke();
    expect(build.confirmPreview(BASE_TIME)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });

    // 2) 收费划区 -> 拒绝
    expect(build.selectTool('zone_residential').ok).toBe(true);
    build.beginStroke(10, 16);
    build.updateStroke(11, 17);
    build.endStroke();
    expect(build.confirmPreview(BASE_TIME)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });

    // 3) 收费放置公共服务 -> 拒绝
    expect(build.selectTool('police_station').ok).toBe(true);
    build.setFacilityPlacementAnchor(10, 16);
    expect(build.confirmPreview(BASE_TIME)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });

    // 4) 收费刷公园 -> 拒绝
    expect(build.selectTool('park').ok).toBe(true);
    build.beginStroke(10, 16);
    build.updateStroke(11, 16);
    build.endStroke();
    expect(build.confirmPreview(BASE_TIME)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });

    // 5) 收费清森林 -> 拒绝
    expect(build.selectTool('clear_forest').ok).toBe(true);
    build.beginStroke(30, 30);
    build.updateStroke(30, 30);
    build.endStroke();
    expect(build.confirmPreview(BASE_TIME)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });
    expect(session.getState().money).toBe(-50_000);

    // 6) 免费操作：调税率、调公共服务预算、造免费公交线、拆除 -> 全部放行
    expect(econ.setTaxTier('all', 'high').changed).toBe(true);
    expect(build.setPublicServiceBudget('police', 'low', BASE_TIME).changed).toBe(true);

    expect(build.selectTool('bus_line').ok).toBe(true);
    expect(build.tapTransitTile(12, 15, BASE_TIME).kind).toBe('added');
    expect(build.tapTransitTile(18, 15, BASE_TIME).kind).toBe('added');
    expect(build.confirmPreview(BASE_TIME).ok).toBe(true);

    expect(build.selectTool('demolish').ok).toBe(true);
    build.tapDemolishTile(10, 15);
    expect(build.confirmDemolish(BASE_TIME).ok).toBe(true);
  });

  it('整点推进不重复扣维护费，并正确触发负资信、破产进入/停红线不解除/严格高于红线解除、在线缓冲倒计时与长工期完工信', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      level: 1,
      money: 500,
      clockOriginMs: BASE_TIME,
      perfNow: () => 0,
    });
    const state = session.getState();
    // 铺 20 格两车道产生稳定小时维护费，触发整点扣费转负
    placeStraightRoad(session, 10, 10, 29);

    const econ = createEconomyController({ session, now: () => BASE_TIME });
    // 初始化时间基准后推进 1 游戏小时（60s）
    session.stepFrame(BASE_TIME);
    const step1 = session.stepFrame(BASE_TIME + 60_000);
    expect(step1.hourlyMaintenanceDelta).not.toBeNull();
    const maintPaid = step1.hourlyMaintenanceDelta?.expenseReported ?? 0;
    expect(maintPaid).toBeGreaterThan(0);
    // 仅扣一次维护费（与 state.money 一致，且记入 24h 账本）
    expect(state.money).toBe(500 - maintPaid);
    expect(state.recentHourlyLedger).toHaveLength(1);
    expect(state.recentHourlyLedger[0]?.roads).toBe(maintPaid);

    // 模拟资金首次跌破 0 -> 写 1 封 money_negative；连续为负不重复写
    session.setMoney(-100);
    session.setMoney(-500);
    expect(state.localMails.filter((m) => m.kind === 'money_negative')).toHaveLength(1);

    // 跌破红线 -> 进入 12 小时破产保护并写 1 封 bankruptcy_protection
    const redline = getBankruptcyRedline(1, BALANCE_CONFIG_V1);
    session.setMoney(redline - 1);
    const enterStep = session.stepFrame(BASE_TIME + 120_000);
    expect(enterStep.bankruptcyEvent).toBe('entered');
    expect(state.bankruptSince).toBe(BASE_TIME + 120_000);
    expect(state.bankruptDeadline).toBe(BASE_TIME + 120_000 + 43_200_000);
    expect(state.localMails.filter((m) => m.kind === 'bankruptcy_protection')).toHaveLength(1);

    const vm12h = econ.getEconomyViewModel(BASE_TIME + 120_000 + 10_000);
    expect(vm12h.inBankruptcyProtection).toBe(true);
    expect(vm12h.bankruptcyMode).toBe('protection_12h');
    expect(vm12h.bankruptcyRemainingMs).toBe(43_200_000 - 10_000);
    expect(econ.getHudSnapshot(BASE_TIME + 120_000 + 10_000)).toEqual({
      displayMoney: vm12h.displayMoney,
      inBankruptcyProtection: true,
      bankruptcyRemainingSec: 43_190,
    });

    // 正好停在红线（money === redline）不得解除破产保护
    session.setMoney(redline);
    const atRedlineStep = session.stepFrame(BASE_TIME + 121_000);
    expect(atRedlineStep.bankruptcyEvent).toBe('none');
    expect(state.bankruptSince).not.toBeNull();

    // 服务端下发离线到期后的 24 分钟在线缓冲（1440s）：客户端准确展示并随在线推进递减
    session.syncMeta({
      bankruptSince: BASE_TIME,
      bankruptDeadline: BASE_TIME + 43_200_000,
      bankruptOnlineLeftSec: 1_440,
      nowMs: BASE_TIME + 121_000,
    });
    const vmGrace = econ.getEconomyViewModel(BASE_TIME + 121_000);
    expect(vmGrace.bankruptcyMode).toBe('online_grace');
    expect(vmGrace.bankruptcyRemainingMs).toBe(1_440_000);
    session.stepFrame(BASE_TIME + 131_000);
    expect(state.bankruptOnlineLeftSec).toBe(1_430);

    // 资金严格高于红线 -> 解除破产保护
    session.setMoney(redline + 1);
    const recoverStep = session.stepFrame(BASE_TIME + 132_000);
    expect(recoverStep.bankruptcyEvent).toBe('recovered');
    expect(state.bankruptSince).toBeNull();
    expect(state.bankruptDeadline).toBeNull();
    expect(state.bankruptOnlineLeftSec).toBeNull();

    // 工期严格 >10 分钟（601s）的工程完工写 build_complete 本地信（含坐标），<=10 分钟（600s）不写
    upsertFacility(state, {
      id: 701,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 40,
      anchorY: 42,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: BASE_TIME + 132_000,
      finishAt: BASE_TIME + 132_000 + 600_000, // 恰好 10 分钟，不写信
    });
    upsertConstruction(state, {
      id: 702,
      objectId: 701,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 20_000,
      startedAt: BASE_TIME + 132_000,
      finishAt: BASE_TIME + 132_000 + 600_000,
      undoUntil: BASE_TIME + 142_000,
    });
    upsertFacility(state, {
      id: 703,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 50,
      anchorY: 52,
      width: 3,
      depth: 3,
      status: 'constructing',
      startedAt: BASE_TIME + 132_000,
      finishAt: BASE_TIME + 132_000 + 601_000, // 严格 > 10 分钟，写信
    });
    upsertConstruction(state, {
      id: 704,
      objectId: 703,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 100_000,
      startedAt: BASE_TIME + 132_000,
      finishAt: BASE_TIME + 132_000 + 601_000,
      undoUntil: BASE_TIME + 142_000,
    });

    session.stepFrame(BASE_TIME + 132_000 + 601_000);
    const buildMails = state.localMails.filter((m) => m.kind === 'build_complete');
    expect(buildMails).toHaveLength(1);
    expect(buildMails[0]).toMatchObject({
      kind: 'build_complete',
      targetX: 51,
      targetY: 53,
    });
    expect(buildMails[0]?.title).toContain('市政厅');
  });
});
