import type { BorderPairView, SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import {
  applyDeliveredRegionResult,
  createCitySimState,
  encodeTerrainSurfaceByte,
  SIM_MAP_SIZE,
  type SimTerrainView,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  upsertFacility,
  upsertRailSegment,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { makeTestBorderPair, makeTestBorderPort, makeTestBorderSide } from './border-test-helpers';
import {
  buildFreightViewModel,
  buildTollSourcesViewModel,
  extractFreightBorderPortsFromPairs,
  extractMatchedThroughRoutePorts,
  formatDailyTollBadgeText,
  type FreightBorderPortRef,
  getBorderPortTradeInfo,
  getBuildingTradeDestination,
  getHubBubbleInfo,
} from './trade-controller';

function makeBuilding(overrides: Partial<SyncBuilding> & { id: number }): SyncBuilding {
  return {
    type: 'industrial',
    anchorX: 40,
    anchorY: 40,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'industrialGood',
    variant: 0,
    styleSeed: overrides.id,
    growthCount: 1,
    density: 'low',
    stars: 2,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [0, 10, 0, 0],
    status: 'active',
    statusSince: 0,
    ...overrides,
  };
}

function makeHub(opts: {
  readonly id: number;
  readonly subtype: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly depth: number;
  readonly level?: number;
}): SyncFacilityObject {
  return {
    id: opts.id,
    kind: 'transport_facility',
    subtype: opts.subtype,
    level: opts.level ?? 1,
    anchorX: opts.x,
    anchorY: opts.y,
    width: opts.width,
    depth: opts.depth,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function makeSimpleTerrainWithRiver(riverX: number): SimTerrainView {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navBits = new Uint8Array((size * size) >> 3);
  for (let y = 0; y < size; y += 1) {
    const idx = tileIndexOf(riverX, y, size);
    surface[idx] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.RIVER, false, TERRAIN_MINERAL.NONE);
    navBits[idx >> 3] = (navBits[idx >> 3] ?? 0) | (1 << (idx & 7));
  }
  return { size, heights, surface, navigableBits: navBits, coastal: true };
}

describe('Issue #36 工作单元 4：trade-controller 无 Pixi 货运与过路费只读视图模型', () => {
  it('getHubBubbleInfo 与 getBorderPortTradeInfo 精确汇总 E10 枢纽与 G5 接口货量、过路费与关联线路', () => {
    const state = createCitySimState({ level: 10 });
    upsertFacility(
      state,
      makeHub({ id: 11, subtype: 'riverPort', x: 20, y: 30, width: 3, depth: 2 }),
    );
    upsertFacility(
      state,
      makeHub({ id: 12, subtype: 'domesticAirport', x: 50, y: 50, width: 8, depth: 6 }),
    );
    upsertFacility(
      state,
      makeHub({
        id: 13,
        subtype: 'internationalAirport',
        x: 80,
        y: 80,
        width: 10,
        depth: 8,
        level: 2,
      }),
    );
    upsertFacility(
      state,
      makeHub({ id: 14, subtype: 'internationalPort', x: 120, y: 240, width: 4, depth: 4 }),
    );
    upsertFacility(state, {
      id: 15,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, makeHub({ id: 16, subtype: 'ramp', x: 30, y: 30, width: 2, depth: 2 }));

    state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, {
      regionId: 'r-1',
      gameDate: 5,
      saleRates: {},
      visitorsShort: 0,
      visitorsLong: 0,
      shoppers: 0,
      byPort: [
        {
          portKey: 'riverPort:11',
          kind: 'riverPort',
          facilityId: 11,
          outboundUnits: 120,
          inboundUnits: 35,
          transitUnits: 45,
          tollAmount: 18_500,
        },
        {
          portKey: 'internationalPort:14',
          kind: 'internationalPort',
          facilityId: 14,
          outboundUnits: 300,
          inboundUnits: 0,
          transitUnits: 150,
          tollAmount: 95_000,
        },
        {
          portKey: 'highway:pair-east',
          kind: 'highway',
          pairId: 'pair-east',
          outboundUnits: 200,
          inboundUnits: 50,
          transitUnits: 180,
          tollAmount: 42_000,
        },
      ],
      transitFlows: [
        {
          fromPortKey: 'highway:pair-west',
          toPortKey: 'internationalPort:14',
          mode: 'highway',
          cargoUnits: 150,
          tollAmount: 95_000,
        },
        {
          fromPortKey: 'highway:pair-west',
          toPortKey: 'highway:pair-east',
          mode: 'highway',
          cargoUnits: 180,
          tollAmount: 42_000,
        },
      ],
    });

    expect(getHubBubbleInfo(state, 999)).toBeNull();
    expect(getHubBubbleInfo(state, 15)).toBeNull();
    expect(getHubBubbleInfo(state, 16)).toBeNull();

    expect(getHubBubbleInfo(state, 11)).toMatchObject({
      facilityId: 11,
      hubKey: 'riverPort',
      displayName: '内河码头',
      outboundUnits: 120,
      inboundUnits: 35,
      transitUnits: 45,
      tollAmount: 18_500,
      relatedFlowKeys: ['outbound:riverPort:11'],
    });

    expect(getHubBubbleInfo(state, 12)).toMatchObject({
      displayName: '国内机场',
      outboundUnits: 0,
      inboundUnits: 0,
      transitUnits: 0,
      tollAmount: 0,
      relatedFlowKeys: [],
    });

    expect(getHubBubbleInfo(state, 13)?.displayName).toBe('国际机场');

    expect(getHubBubbleInfo(state, 14)).toMatchObject({
      displayName: '国际港',
      outboundUnits: 300,
      transitUnits: 150,
      tollAmount: 95_000,
      relatedFlowKeys: [
        'outbound:internationalPort:14',
        'transit:highway:highway:pair-west->internationalPort:14',
      ],
    });

    expect(getBorderPortTradeInfo(state, 'pair-east', 'highway')).toEqual({
      pairId: 'pair-east',
      kind: 'highway',
      portKey: 'highway:pair-east',
      outboundUnits: 200,
      inboundUnits: 50,
      transitUnits: 180,
      dailyCargoUnits: 430,
      tollAmount: 42_000,
    });
    expect(getBorderPortTradeInfo(state, 'pair-none', 'rail')).toEqual({
      pairId: 'pair-none',
      kind: 'rail',
      portKey: 'rail:pair-none',
      outboundUnits: 0,
      inboundUnits: 0,
      transitUnits: 0,
      dailyCargoUnits: 0,
      tollAmount: 0,
    });
  });

  it('getBuildingTradeDestination 校验实心/空心星、首缺通道顺位与跳转动作、以及去向文案', () => {
    const state = createCitySimState({ level: 10 });
    const home = makeBuilding({ id: 1, type: 'residential', category: 'residential', stars: 2 });
    const mall = makeBuilding({ id: 2, type: 'commercial', category: 'retail', stars: 2 });
    const ind2 = makeBuilding({ id: 3, type: 'industrial', category: 'industrialGood', stars: 2 });
    const ind3 = makeBuilding({ id: 4, type: 'industrial', category: 'highTech', stars: 3 });
    const office4 = makeBuilding({
      id: 5,
      type: 'commercial',
      category: 'businessService',
      stars: 4,
    });
    for (const b of [home, mall, ind2, ind3, office4]) upsertBuilding(state, b);
    state.localMarketSnapshot.buildingSolidStars.set(3, 1);
    state.localMarketSnapshot.buildingSolidStars.set(4, 2);
    state.localMarketSnapshot.buildingSolidStars.set(5, 3);

    expect(getBuildingTradeDestination(state, home)).toMatchObject({
      destinationText: '',
      missingChannel: null,
      missingChannelAction: null,
    });
    expect(getBuildingTradeDestination(state, mall)).toMatchObject({
      destinationText: '只卖本市',
      missingChannel: null,
      missingChannelAction: null,
    });

    // 无任何外部通道：2★ 工业首缺 riverPort，去向为“只卖本市”
    expect(getBuildingTradeDestination(state, ind2)).toMatchObject({
      stars: 2,
      solidStars: 1,
      hollowStars: 1,
      missingChannel: 'riverPort',
      missingChannelAction: {
        channel: 'riverPort',
        iconKind: 'river_port',
        buildTool: 'river_port',
        buildCategory: 'hubs',
        openFreightView: false,
      },
      soldExternally: false,
      destinationText: '只卖本市',
    });

    // 建好内河码头后：首缺 rail
    upsertFacility(
      state,
      makeHub({ id: 20, subtype: 'riverPort', x: 10, y: 10, width: 3, depth: 2 }),
    );
    expect(getBuildingTradeDestination(state, ind2).missingChannelAction).toMatchObject({
      channel: 'rail',
      buildTool: 'rail_freight_station',
      buildCategory: 'roads',
      openFreightView: false,
    });

    // 铺好铁轨后：3★ 工业首缺 airport（domestic_airport），2★ 工业通道齐备变 neighbor（跳 F7）
    upsertRailSegment(state, {
      id: 21,
      tiles: [tileIndexOf(10, 20, SIM_MAP_SIZE), tileIndexOf(11, 20, SIM_MAP_SIZE)],
      length: 2,
    });
    expect(getBuildingTradeDestination(state, ind2).missingChannelAction).toMatchObject({
      channel: 'neighbor',
      iconKind: 'neighbor',
      openFreightView: true,
    });
    expect(getBuildingTradeDestination(state, ind3).missingChannelAction).toMatchObject({
      channel: 'airport',
      buildTool: 'domestic_airport',
      buildCategory: 'hubs',
      openFreightView: false,
    });

    // 4★ 办公空心：首缺 internationalAirport；建好国际机场后通道齐备变 neighbor
    expect(getBuildingTradeDestination(state, office4).missingChannelAction).toMatchObject({
      channel: 'internationalAirport',
      buildTool: 'international_airport',
      openFreightView: false,
    });
    upsertFacility(
      state,
      makeHub({
        id: 22,
        subtype: 'internationalAirport',
        x: 60,
        y: 60,
        width: 10,
        depth: 8,
        level: 2,
      }),
    );
    expect(getBuildingTradeDestination(state, office4).missingChannelAction).toMatchObject({
      channel: 'neighbor',
      openFreightView: true,
    });

    // 下发地区结算且 2★ 工业实心星达 2★、4★ 办公实心星达 4★ 后显示真实去向
    state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, {
      regionId: 'r-1',
      gameDate: 2,
      saleRates: { 'industrialGood:2': 800, 'officeService:4': 700 },
      visitorsShort: 0,
      visitorsLong: 0,
      shoppers: 0,
      tierSaleRates: {
        'industrialGood:2': { regionalMilli: 800, nationalMilli: 0, foreignMilli: 0 },
        'officeService:4': { regionalMilli: 0, nationalMilli: 0, foreignMilli: 700 },
      },
      mainDestinations: {
        industrialGood: '青川地区',
        officeService: '海蓝联邦',
      },
    });
    state.localMarketSnapshot.buildingSolidStars.set(3, 2);
    state.localMarketSnapshot.buildingSolidStars.set(5, 4);

    expect(getBuildingTradeDestination(state, ind2)).toMatchObject({
      soldExternally: true,
      destinationName: '青川地区',
      destinationText: '销往青川地区',
      missingChannel: null,
    });
    expect(getBuildingTradeDestination(state, office4)).toMatchObject({
      soldExternally: true,
      destinationName: '海蓝联邦',
      destinationText: '销往海蓝联邦',
      missingChannel: null,
    });
  });

  it('buildFreightViewModel 与 buildTollSourcesViewModel 完整校验 5 分项过滤、粗细档、河口与热力等级', () => {
    const state = createCitySimState({ level: 3 });
    const terrain = makeSimpleTerrainWithRiver(88);
    upsertBuilding(state, makeBuilding({ id: 1, anchorX: 60, anchorY: 60, width: 4, depth: 4 }));
    upsertFacility(
      state,
      makeHub({ id: 30, subtype: 'riverPort', x: 90, y: 100, width: 3, depth: 2 }),
    );
    upsertFacility(
      state,
      makeHub({
        id: 31,
        subtype: 'internationalAirport',
        x: 140,
        y: 140,
        width: 10,
        depth: 8,
        level: 2,
      }),
    );

    const borderPorts: FreightBorderPortRef[] = [
      {
        pairId: 'p-w',
        edge: 'W',
        cell: 80,
        kind: 'highway',
        matched: true,
        neighborName: '西城',
      },
      {
        pairId: 'p-e',
        edge: 'E',
        cell: 80,
        kind: 'highway',
        matched: true,
        neighborName: '东城',
        neighborRegionName: '东岳地区',
        isCrossRegion: true,
      },
      {
        pairId: 'p-n',
        edge: 'N',
        cell: 120,
        kind: 'rail',
        matched: true,
        neighborName: '北城',
      },
    ];

    state.tradeDelivered = applyDeliveredRegionResult(state.tradeDelivered, {
      regionId: 'r-1',
      gameDate: 7,
      saleRates: {},
      visitorsShort: 0,
      visitorsLong: 0,
      shoppers: 0,
      byPort: [
        {
          portKey: 'highway:p-e',
          kind: 'highway',
          pairId: 'p-e',
          outboundUnits: 300,
          inboundUnits: 0,
          transitUnits: 600,
          tollAmount: 125_000,
        },
        {
          portKey: 'rail:p-n',
          kind: 'rail',
          pairId: 'p-n',
          outboundUnits: 150,
          inboundUnits: 0,
          transitUnits: 0,
          tollAmount: 0,
        },
        {
          portKey: 'riverPort:30',
          kind: 'riverPort',
          facilityId: 30,
          outboundUnits: 90,
          inboundUnits: 0,
          transitUnits: 0,
          tollAmount: 55_000,
        },
        {
          portKey: 'waterway:river',
          kind: 'riverPort',
          outboundUnits: 0,
          inboundUnits: 0,
          transitUnits: 80,
          tollAmount: 20_000,
        },
        {
          portKey: 'internationalAirport:31',
          kind: 'internationalAirport',
          facilityId: 31,
          outboundUnits: 200,
          inboundUnits: 0,
          transitUnits: 0,
          tollAmount: 0,
        },
      ],
      transitFlows: [
        {
          fromPortKey: 'highway:p-w',
          toPortKey: 'highway:p-e',
          mode: 'highway',
          cargoUnits: 600,
          tollAmount: 125_000,
        },
      ],
      mainDestinations: { industrialGood: '银星国' },
    });

    // 3 级城市：全部/水运/铁路解锁，公路(Lv7)/航空(Lv8)锁定
    const lv3Highway = buildFreightViewModel(state, 'highway', borderPorts, [], { terrain });
    expect(lv3Highway.unlocked).toBe(false);
    expect(lv3Highway.flows).toEqual([]);
    expect(lv3Highway.tollBadges).toEqual([]);
    expect(lv3Highway.subModes.map((m) => [m.subMode, m.unlocked, m.lockedHint])).toEqual([
      ['all', true, null],
      ['highway', false, 'Lv7 解锁'],
      ['rail', true, null],
      ['waterway', true, null],
      ['air', false, 'Lv8 解锁'],
    ]);

    // 升到 9 级：全部分项解锁
    state.level = 9;
    const allVm = buildFreightViewModel(
      state,
      'all',
      borderPorts,
      [
        { edge: 'E', displayName: '东城', isCrossRegion: true },
        { edge: 'N', displayName: '北城' },
      ],
      { terrain },
    );
    expect(allVm.unlocked).toBe(true);
    expect(allVm.outboundFlows).toHaveLength(4);
    expect(allVm.transitFlows).toHaveLength(1);
    expect(allVm.flows).toHaveLength(5);
    // 过境流 600 为最大货量 -> 3 档，300 -> 2 档，90 -> 1 档
    const transit = allVm.transitFlows[0];
    expect(transit).toMatchObject({
      mode: 'highway',
      fromX: 0,
      fromY: 80,
      toX: 255,
      toY: 80,
      thicknessTier: 3,
      destinationLabel: '东岳地区',
    });
    expect(allVm.outboundFlows.find((f) => f.toPortKey === 'highway:p-e')?.thicknessTier).toBe(2);
    expect(allVm.outboundFlows.find((f) => f.toPortKey === 'riverPort:30')?.thicknessTier).toBe(1);
    expect(allVm.tollBadges.map((b) => [b.portKey, b.badgeText])).toEqual([
      ['highway:p-e', '过路 +¥1,250/天'],
      ['riverPort:30', '过路 +¥550/天'],
      ['waterway:river', '过路 +¥200/天'],
    ]);
    expect(allVm.edgeNeighbors.map((e) => e.edge)).toEqual(['N', 'E']);

    // 单方式过滤（air）仅保留航空出货流
    const airVm = buildFreightViewModel(state, 'air', borderPorts, [], { terrain });
    expect(airVm.flows).toHaveLength(1);
    expect(airVm.flows[0]).toMatchObject({
      mode: 'air',
      exitIconKind: 'international_airport',
      destinationLabel: '银星国',
    });

    // C2b 过路费来源视图：仅收录 tollAmount > 0，按金额降序并分 1–3 档热力
    const tollVm = buildTollSourcesViewModel(state, borderPorts, { terrain });
    expect(tollVm.totalDailyToll).toBe(200_000);
    expect(tollVm.maxDailyToll).toBe(125_000);
    expect(tollVm.sources.map((s) => [s.portKey, s.sourceKind, s.heatLevel])).toEqual([
      ['highway:p-e', 'border_port', 3],
      ['riverPort:30', 'hub_facility', 2],
      ['waterway:river', 'river_mouth', 1],
    ]);
    expect(tollVm.sources[2]).toMatchObject({
      x: 88,
      y: 0,
      displayName: '通航河口',
      badgeText: '过路 +¥200/天',
    });
    expect(formatDailyTollBadgeText(12_345_600)).toBe('过路 +¥123,456/天');

    // 验证 BorderPairView 转换辅助函数仅提取两边接好的接口
    const samplePairs: BorderPairView[] = [
      makeTestBorderPair({
        pairId: 'pair-1',
        edge: 'E',
        neighborSlotId: 's-2',
        neighborCityId: 'c-2',
        neighborName: '东邻',
        neighborAvatarId: 1,
        neighborProtectedUntil: null,
        ports: {
          highway: makeTestBorderPort({
            cell: 64,
            everConnected: true,
            ourSide: makeTestBorderSide({ head: 'highway', matched: true, state: 'connected' }),
            neighborSide: makeTestBorderSide({
              head: 'highway',
              matched: true,
              state: 'connected',
            }),
          }),
          rail: makeTestBorderPort({
            cell: 128,
            ourSide: makeTestBorderSide({ head: 'rail', matched: false, state: 'none' }),
            neighborSide: makeTestBorderSide({ head: 'none', matched: false, state: 'none' }),
          }),
        },
      }),
    ];
    expect(extractMatchedThroughRoutePorts(samplePairs)).toEqual([
      { pairId: 'pair-1', edge: 'E', cell: 64, kind: 'highway', matched: true },
    ]);
    expect(extractFreightBorderPortsFromPairs(samplePairs)).toHaveLength(2);
  });
});
