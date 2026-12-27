import type { RegionResultSummary, SyncFacilityObject } from '@city-link/protocol';
import {
  addRoadSegment,
  applyDeliveredRegionResult,
  BALANCE_CONFIG_V1,
  rebuildRoadGridAndGraph,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import { Graphics } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCitySimSession } from '../game/city-sim-bridge';
import { createEconomyController } from '../game/economy-controller';
import {
  buildFreightViewModel,
  type FreightBorderPortRef,
  getHubBubbleInfo,
} from '../game/trade-controller';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { BuildingLayer } from './building-layer';
import { createCityMapView } from './city-map-view';
import { EconomyOverlay } from './economy-overlay';
import { drawDetailedFacility, packBakedFacilityColor } from './facility-draw';
import { FREIGHT_ARROW_PERIOD_MS, FREIGHT_MODE_COLORS, FreightOverlay } from './freight-overlay';
import { drawTransportHubFacility, packBakedTransportHubColor } from './hub-draw';

const BASE_TIME = 1_760_000_000_000;

function makeTerrain(): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navFlags = new Uint8Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const riverIdx = y * size + 15;
    surface[riverIdx] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
    navFlags[riverIdx] = 1;
    const seaIdx = y * size + 50;
    surface[seaIdx] = encodeSurfaceByte(WATER_SEA, false, MINERAL_NONE);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 3605,
      salt: 0,
      terrainScore: 880,
      mineralArea: 0,
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navFlags),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

function makeHubFacility(
  id: number,
  subtype: string,
  level: number,
  rect: { readonly x: number; readonly y: number; readonly w: number; readonly d: number },
  status: SyncFacilityObject['status'] = 'active',
): SyncFacilityObject {
  return {
    id,
    kind: 'transport_facility',
    subtype,
    level,
    anchorX: rect.x,
    anchorY: rect.y,
    width: rect.w,
    depth: rect.d,
    status,
    startedAt: 0,
    finishAt: 0,
  };
}

const SAMPLE_BORDER_PORTS: readonly FreightBorderPortRef[] = [
  {
    pairId: 'pair-e',
    edge: 'E',
    cell: 120,
    kind: 'highway',
    matched: true,
    neighborName: '北岭',
  },
  {
    pairId: 'pair-w',
    edge: 'W',
    cell: 120,
    kind: 'highway',
    matched: true,
    neighborName: '江屿市',
  },
  {
    pairId: 'pair-n',
    edge: 'N',
    cell: 120,
    kind: 'rail',
    matched: true,
    neighborName: '云港市',
  },
];

function makeDeliveredResult(): RegionResultSummary {
  return {
    regionId: 'r-1',
    gameDate: 5,
    saleRates: { 'industrialGood:2': 800, 'highTech:3': 700, 'officeService:4': 900 },
    visitorsShort: 100,
    visitorsLong: 50,
    shoppers: 80,
    byPort: [
      {
        portKey: 'highway:pair-e',
        kind: 'highway',
        pairId: 'pair-e',
        outboundUnits: 340,
        inboundUnits: 40,
        transitUnits: 120,
        tollAmount: 29_000,
      },
      {
        portKey: 'rail:pair-n',
        kind: 'rail',
        pairId: 'pair-n',
        outboundUnits: 200,
        inboundUnits: 10,
        transitUnits: 0,
        tollAmount: 0,
      },
      {
        portKey: 'riverPort:101',
        kind: 'riverPort',
        facilityId: 101,
        outboundUnits: 120,
        inboundUnits: 45,
        transitUnits: 60,
        tollAmount: 9_500,
      },
      {
        portKey: 'internationalAirport:103',
        kind: 'internationalAirport',
        facilityId: 103,
        outboundUnits: 160,
        inboundUnits: 30,
        transitUnits: 40,
        tollAmount: 14_000,
      },
      {
        portKey: 'waterway:river',
        kind: 'riverPort',
        outboundUnits: 0,
        inboundUnits: 0,
        transitUnits: 90,
        tollAmount: 14_000,
      },
    ],
    transitFlows: [
      {
        fromPortKey: 'highway:pair-w',
        toPortKey: 'highway:pair-e',
        mode: 'highway',
        cargoUnits: 120,
        tollAmount: 29_000,
      },
      {
        fromPortKey: 'riverPort:101',
        toPortKey: 'waterway:river',
        mode: 'waterway',
        cargoUnits: 60,
        tollAmount: 9_500,
      },
    ],
    mainDestinations: {
      industrialGood: '北岭',
      highTech: '东海地区',
      officeService: '星港联邦',
    },
  };
}

describe('渲染层：4 类交通枢纽 2.5D 绘制、F7 FreightOverlay 与 C2b EconomyOverlay', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('4 类交通枢纽均支持 2.5D 程序化绘制与预画图集着色，施工态返回 -1 并绘工地底板', () => {
    const terrain = makeTerrain();
    const hubs = [
      makeHubFacility(101, 'riverPort', 1, { x: 16, y: 20, w: 3, d: 2 }, 'active'),
      makeHubFacility(102, 'domesticAirport', 1, { x: 24, y: 20, w: 8, d: 6 }, 'active'),
      makeHubFacility(103, 'internationalAirport', 2, { x: 24, y: 30, w: 10, d: 8 }, 'active'),
      makeHubFacility(104, 'internationalPort', 1, { x: 46, y: 20, w: 4, d: 4 }, 'active'),
    ];

    for (const hub of hubs) {
      const g = new Graphics();
      expect(drawTransportHubFacility(g, terrain, hub, 1)).toBe(true);
      expect(packBakedTransportHubColor(hub)).toBeGreaterThan(0);
      expect(packBakedFacilityColor(hub)).toBe(packBakedTransportHubColor(hub));
      drawDetailedFacility(g, terrain, hub);
      g.destroy();
    }

    // 施工中返回 -1（不写预画实体色）并走工地脚手架底板
    const constructingHub = makeHubFacility(
      105,
      'riverPort',
      1,
      { x: 16, y: 26, w: 3, d: 2 },
      'constructing',
    );
    expect(packBakedTransportHubColor(constructingHub)).toBe(-1);
    const gConst = new Graphics();
    drawDetailedFacility(gConst, terrain, constructingHub);
    gConst.destroy();

    // BuildingLayer 能正确挂载 4 类枢纽（含 10×8 大占地与升级中状态）
    const session = createCitySimSession({ terrain, level: 10, money: 500_000_000 });
    const state = session.getState();
    for (const hub of hubs) upsertFacility(state, hub);
    const upgradingAirport = makeHubFacility(
      106,
      'domesticAirport',
      1,
      { x: 35, y: 30, w: 8, d: 6 },
      'upgrading',
    );
    upsertFacility(state, upgradingAirport);
    session.notifyStateMutated();

    const layer = new BuildingLayer(terrain);
    layer.setSnapshot(session.getRenderSnapshot(BASE_TIME));
    expect(layer.getStats().facilityCount).toBe(5);
    layer.destroy();
  });

  it('FreightOverlay 按 4 种方式渲染流动箭头、支持 0.5 稳态定格与 2,000 ms 循环、出口去向签、过路费小签及 E10 高亮', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 10, money: 500_000_000 });
    const state = session.getState();
    upsertFacility(state, makeHubFacility(101, 'riverPort', 1, { x: 16, y: 20, w: 3, d: 2 }));
    upsertFacility(
      state,
      makeHubFacility(103, 'internationalAirport', 2, { x: 24, y: 30, w: 10, d: 8 }),
    );
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeDeliveredResult(),
      3,
    );
    session.notifyStateMutated();

    expect(FREIGHT_MODE_COLORS.highway).not.toBe(FREIGHT_MODE_COLORS.rail);
    expect(FREIGHT_MODE_COLORS.waterway).not.toBe(FREIGHT_MODE_COLORS.air);

    const overlay = new FreightOverlay(terrain);
    const vmAll = buildFreightViewModel(state, 'all', SAMPLE_BORDER_PORTS, [], {
      terrain: session.getTerrainView(),
    });
    overlay.setFreightViewModel(vmAll);
    expect(overlay.getStats()).toMatchObject({
      active: true,
      subMode: 'all',
      flowCount: vmAll.flows.length,
      tollBadgeCount: vmAll.tollBadges.length,
    });
    expect(overlay.getStats().exitTagCount).toBeGreaterThan(0);

    const texts = collectTexts(overlay.screenLayer).join(' ');
    expect(texts).toContain('→ 北岭');
    expect(texts).toContain('过路');
    expect(texts).toContain('+¥290/天');
    expect(texts).toContain('+¥95/天');

    // 确定性定格 0.5 稳态帧后 tick 不改变相位；恢复 null 后按 2,000 ms 循环
    overlay.setAnimationPhase(0.5);
    expect(overlay.getStats().animationPhase).toBeCloseTo(0.5, 5);
    overlay.tick(750);
    expect(overlay.getStats().animationPhase).toBeCloseTo(0.5, 5);

    overlay.setAnimationPhase(null);
    overlay.tick(FREIGHT_ARROW_PERIOD_MS / 4);
    expect(overlay.getStats().animationPhase).toBeCloseTo(0.25, 5);

    // 切换分项只保留对应方式的流
    const vmWater = buildFreightViewModel(state, 'waterway', SAMPLE_BORDER_PORTS, [], {
      terrain: session.getTerrainView(),
    });
    overlay.setFreightViewModel(vmWater);
    expect(overlay.getStats().subMode).toBe('waterway');
    expect(overlay.getStats().flowCount).toBe(vmWater.flows.length);
    expect(vmWater.flows.every((f) => f.mode === 'waterway')).toBe(true);

    // E10 枢纽高亮开启与清除
    const hubInfo = getHubBubbleInfo(state, 101);
    expect(hubInfo).not.toBeNull();
    overlay.setHubHighlight({
      facilityId: 101,
      hubKey: 'riverPort',
      anchorX: 16,
      anchorY: 20,
      width: 3,
      depth: 2,
      flows: vmAll.flows.filter((f) => hubInfo?.relatedFlowKeys.includes(f.flowKey)),
    });
    expect(overlay.getStats().hubHighlightFacilityId).toBe(101);
    expect(overlay.getStats().hubHighlightFlowCount).toBeGreaterThan(0);

    overlay.setHubHighlight(null);
    expect(overlay.getStats().hubHighlightFacilityId).toBeNull();
    overlay.destroy();
  });

  it('EconomyOverlay C2b 过路费模式在 worldLayer 高亮来源并在 screenLayer 挂“过路 +¥N/天”小签，保持 2 个 Graphics 节点', () => {
    const terrain = makeTerrain();
    const session = createCitySimSession({ terrain, level: 10, money: 500_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 6 }, (_, i) => tileIndexOf(19, 18 + i, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, makeHubFacility(101, 'riverPort', 1, { x: 16, y: 20, w: 3, d: 2 }));
    upsertFacility(
      state,
      makeHubFacility(103, 'internationalAirport', 2, { x: 24, y: 30, w: 10, d: 8 }),
    );
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
    state.tradeDelivered = applyDeliveredRegionResult(
      state.tradeDelivered,
      makeDeliveredResult(),
      3,
    );
    session.notifyStateMutated();

    const econ = createEconomyController({
      session,
      getBorderPorts: () => SAMPLE_BORDER_PORTS,
      now: () => BASE_TIME,
    });
    const tollData = econ.getEconomyOverlayData('toll');
    expect(tollData.kind).toBe('toll');
    expect(tollData.emptyMessage).toBeNull();
    expect(tollData.tollSources?.sources.length).toBe(4);
    expect(tollData.tollSources?.totalDailyToll).toBe(66_500);

    const overlay = new EconomyOverlay(terrain);
    expect(overlay.view.children).toHaveLength(2);
    overlay.setOverlayData(tollData);
    expect(overlay.getStats().highlightedTollSourceCount).toBe(4);
    expect(findByLabel(overlay.screenLayer, 'toll-source-badge-highway:pair-e')).not.toBeNull();
    expect(findByLabel(overlay.screenLayer, 'toll-source-badge-riverPort:101')).not.toBeNull();
    expect(collectTexts(overlay.screenLayer).join(' ')).toContain('+¥290/天');
    expect(collectTexts(overlay.screenLayer).join(' ')).toContain('+¥95/天');

    overlay.setOverlayData(null);
    expect(overlay.screenLayer.children).toHaveLength(0);
    overlay.destroy();

    // CityMapView 完整集成冻结时钟与统计回传
    const mapView = createCityMapView({ terrain, viewport: { width: 390, height: 844 } });
    mapView.setFreightViewModel(
      buildFreightViewModel(state, 'all', SAMPLE_BORDER_PORTS, [], {
        terrain: session.getTerrainView(),
      }),
    );
    mapView.setTransportFrozenTime(0);
    expect(mapView.getRenderStats().freightOverlay.frozenPhase).toBeCloseTo(0.5, 5);
    mapView.setEconomyOverlay(tollData);
    expect(mapView.getRenderStats().economyOverlay.highlightedTollSourceCount).toBe(4);
    mapView.destroy();
  });
});
