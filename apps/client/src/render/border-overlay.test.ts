import type { BorderPairView, BorderPortView, EdgeDirection } from '@city-link/protocol';
import { createGoldenTestTerrain, SIM_MAP_SIZE } from '@city-link/sim';
import { encodeSurfaceByte, type TerrainData, WATER_RIVER } from '@city-link/terrain/codec';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BorderDragPreviewResult } from '../game/border-preview';
import { selectEdgeSummaries } from '../game/border-selectors';
import {
  makeTestBorderPair,
  makeTestBorderPort,
  makeTestBorderSide,
} from '../game/border-test-helpers';
import { collectTexts, findByLabel, installMockCanvasAdapter } from '../ui/test-helpers';
import { BorderOverlay, scanBorderRiverCrossings } from './border-overlay';
import { MapCamera, ZOOM_TIERS } from './map-camera';

const NOW_MS = 1_730_000_000_000;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function makeTerrainWithRivers(): TerrainData {
  const golden = createGoldenTestTerrain();
  const surface = new Uint8Array(golden.surface);
  // 在北边 x=60..64 与东边 y=120..124 放两条进出边界的河流
  for (let x = 60; x <= 64; x += 1) {
    surface[x] = encodeSurfaceByte(WATER_RIVER, false, 0);
  }
  for (let y = 120; y <= 124; y += 1) {
    surface[y * SIM_MAP_SIZE + (SIM_MAP_SIZE - 1)] = encodeSurfaceByte(WATER_RIVER, false, 0);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: SIM_MAP_SIZE,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 101,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: true, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights: golden.heights,
    surface,
    navigableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * SIM_MAP_SIZE) / 8)),
    edgeBuildableBits: new Uint8Array(Math.ceil((SIM_MAP_SIZE * 4) / 8)),
  };
}

const makeSide = makeTestBorderSide;

function makePort(cell: number, overrides: Partial<BorderPortView> = {}): BorderPortView {
  return makeTestBorderPort({
    cell,
    ourSide: makeSide(),
    neighborSide: makeSide(),
    ...overrides,
  });
}

function makePair(edge: EdgeDirection, overrides: Partial<BorderPairView> = {}): BorderPairView {
  return makeTestBorderPair({
    pairId: `pair_${edge}`,
    edge,
    neighborSlotId: `slot_${edge}`,
    neighborCityId: `city_${edge}`,
    neighborName: `邻城${edge}`,
    neighborAvatarId: 2,
    neighborProtectedUntil: 0,
    ports: {},
    ...overrides,
  });
}

function mustFind<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected node not found: ${label}`);
  }
  return value;
}

describe('BorderOverlay: 地图四边标牌、9 种接口圆环、高亮叠加层与 44px 拾取', () => {
  let restoreCanvas: () => void;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas();
  });

  it('扫描四边河流进出口并渲染小船（跨地区河不额外画口岸旗）', () => {
    const terrain = makeTerrainWithRivers();
    const crossings = scanBorderRiverCrossings(terrain);
    expect(crossings.some((c) => c.edge === 'N' && c.cell === 62)).toBe(true);
    expect(crossings.some((c) => c.edge === 'E' && c.cell === 122)).toBe(true);

    const overlay = new BorderOverlay(terrain);
    expect(overlay.getStats().riverBoatCount).toBe(crossings.length);
    const boatNode = mustFind(
      findByLabel(overlay.screenLayer, 'border-river-boat-N-62'),
      'border-river-boat-N-62',
    );
    expect(findByLabel(boatNode, 'border-port-gateway-flag')).toBeNull();
    overlay.destroy();
  });

  it('渲染四边邻居标牌（有邻居、保护期嫩芽剩 N 天、空白）与跨地区口岸小旗和地区名', () => {
    const terrain = makeTerrainWithRivers();
    const overlay = new BorderOverlay(terrain);
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(0, 2048, ZOOM_TIERS.overview);

    const pairs: BorderPairView[] = [
      makePair('N', {
        neighborName: '云港市',
        neighborProtectedUntil: NOW_MS + 2 * DAY_MS,
        gatewayId: 'gw_n',
        neighborRegionName: '云川地区',
        ports: {
          highway: makePort(120, {
            everConnected: true,
            ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
            neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          }),
        },
      }),
      makePair('S', {
        neighborCityId: null,
        neighborName: null,
        neighborAvatarId: null,
        ports: {
          rail: makePort(100, {
            ourSide: makeSide({ head: 'rail', matched: false, state: 'none' }),
          }),
        },
      }),
    ];

    const summaries = selectEdgeSummaries({
      neighbors: [],
      pairs,
      context: { nowMs: NOW_MS, cityLevel: 4, isOnline: true, hasSeenFirstConnectGuide: true },
    });
    overlay.setEdgeSummaries(summaries);
    overlay.updateScreenLayout(camera);

    const northBadge = mustFind(
      findByLabel(overlay.screenLayer, 'border-edge-badge-N'),
      'border-edge-badge-N',
    );
    const southBadge = mustFind(
      findByLabel(overlay.screenLayer, 'border-edge-badge-S'),
      'border-edge-badge-S',
    );
    expect(collectTexts(northBadge)).toContain('云港市');
    expect(collectTexts(northBadge)).toContain('剩 2 天');
    expect(collectTexts(southBadge)).toContain('空白');

    const portMarker = mustFind(
      findByLabel(overlay.screenLayer, 'border-port-marker-pair_N-highway'),
      'border-port-marker-pair_N-highway',
    );
    const flagTag = mustFind(
      findByLabel(portMarker, 'border-port-gateway-flag'),
      'border-port-gateway-flag',
    );
    expect(collectTexts(flagTag)).toContain('云川地区');
    overlay.destroy();
  });

  it('覆盖全部 9 种接口状态并支持动效定格关键帧与接好闪光', () => {
    const terrain = makeTerrainWithRivers();
    const overlay = new BorderOverlay(terrain);
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(0, 2048, ZOOM_TIERS.overview);

    const pairs: BorderPairView[] = [
      makePair('N', {
        ports: {
          highway: makePort(50, {
            ourSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
            neighborSide: makeSide({ head: 'highway', matched: true, state: 'connected' }),
          }),
          rail: makePort(80, {
            ourSide: makeSide({ head: 'rail', matched: false, state: 'none' }),
            neighborSide: makeSide({ state: 'running', deadline: NOW_MS + 4 * DAY_MS }),
          }),
        },
      }),
      makePair('E', {
        neighborCityId: null,
        neighborName: null,
        ports: {
          highway: makePort(60, {
            everConnected: false,
            ourSide: makeSide({ head: 'highway' }),
          }),
          rail: makePort(90, {
            everConnected: true,
            ourSide: makeSide({ head: 'rail' }),
          }),
        },
      }),
      makePair('S', {
        ports: {
          highway: makePort(70, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 5 * DAY_MS }),
            neighborSide: makeSide({ head: 'highway' }),
          }),
          rail: makePort(110, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 9 * HOUR_MS }),
            neighborSide: makeSide({ head: 'rail' }),
          }),
        },
      }),
      makePair('W', {
        ports: {
          highway: makePort(65, {
            ourSide: makeSide({ state: 'queued', waitingReason: 'queued' }),
            neighborSide: makeSide({ head: 'highway' }),
          }),
          rail: makePort(130, {
            ourSide: makeSide({
              state: 'frozen',
              since: NOW_MS - 300_000,
              connectFinish: NOW_MS + 300_000,
              connectConstruction: 99,
            }),
            neighborSide: makeSide({ head: 'rail' }),
          }),
        },
      }),
    ];

    const summaries = selectEdgeSummaries({
      neighbors: [],
      pairs,
      context: { nowMs: NOW_MS, cityLevel: 4, isOnline: true, hasSeenFirstConnectGuide: true },
    });
    overlay.setEdgeSummaries(summaries);
    overlay.updateScreenLayout(camera);

    expect(overlay.getStats().portMarkerCount).toBe(8);
    expect(collectTexts(overlay.screenLayer)).toContain('⋯');
    expect(collectTexts(overlay.screenLayer)).toContain('剩 5 天');
    expect(collectTexts(overlay.screenLayer)).toContain('剩 9 小时');
    expect(collectTexts(overlay.screenLayer)).toContain('排队中');

    // 验证接好闪光在开启动效时进入活跃态，定格或关闭动效后清零并定格关键帧 0.5
    overlay.triggerConnectedFlash('pair_N', 'highway');
    expect(overlay.getStats().activeConnectedFlashCount).toBe(1);
    overlay.setFrozenTime(0, 0.5);
    expect(overlay.getStats().activeConnectedFlashCount).toBe(0);
    expect(overlay.getStats().pulsePhase).toBe(0.5);
    overlay.setAnimationsEnabled(false);
    overlay.triggerConnectedFlash('pair_N', 'highway');
    expect(overlay.getStats().activeConnectedFlashCount).toBe(0);
    overlay.destroy();
  });

  it('渲染主路网淡金光、D3b/D3c 边界拖拽与原因图标、G3 货运站高亮与全城档 44px 优先拾取', () => {
    const terrain = makeTerrainWithRivers();
    const overlay = new BorderOverlay(terrain);
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(0, 2048, ZOOM_TIERS.overview);

    const pairs: BorderPairView[] = [
      makePair('N', {
        ports: {
          rail: makePort(128, {
            ourSide: makeSide({ state: 'running', deadline: NOW_MS + 3 * DAY_MS }),
            neighborSide: makeSide({ head: 'rail' }),
          }),
        },
      }),
    ];
    const summaries = selectEdgeSummaries({
      neighbors: [],
      pairs,
      context: { nowMs: NOW_MS, cityLevel: 4, isOnline: true, hasSeenFirstConnectGuide: true },
    });
    overlay.setEdgeSummaries(summaries);
    overlay.setMainRoadHighlightTiles([10 * SIM_MAP_SIZE + 10, 10 * SIM_MAP_SIZE + 11]);
    overlay.setConnectHighlight({
      railStubHighlightTiles: [128, 129, SIM_MAP_SIZE + 128, SIM_MAP_SIZE + 129],
      stubRampRect: { anchorX: 128, anchorY: 0, width: 2, depth: 2 },
      disconnectedTileIndex: 128,
    });

    const dragPreview: BorderDragPreviewResult = {
      edge: 'N',
      kind: 'rail',
      pairId: 'pair_N',
      isOnline: true,
      edgeAllowed: false,
      edgeBlockReason: 'COOLDOWN',
      edgeBlockIcon: 'cooldown_clock',
      cooldownDaysLeft: 3,
      allowedCellRanges: [],
      touchedBorderEntry: null,
      orthogonalValid: false,
      cellInAllowedRange: false,
      connectedToMainNet: false,
      showDisconnectedLinkIcon: true,
      mainRoadHighlightTiles: [10 * SIM_MAP_SIZE + 10],
      canConfirmBorderBuild: false,
      confirmBlockReason: 'COOLDOWN',
    };
    overlay.setDragOverlay({ preview: dragPreview, tipTileIndex: 128 });
    overlay.updateScreenLayout(camera);

    const stats = overlay.getStats();
    expect(stats.mainRoadTileCount).toBe(2);
    expect(stats.railStubHighlightTileCount).toBe(4);
    expect(stats.hasDragOverlay).toBe(true);
    const hint = mustFind(
      findByLabel(overlay.screenLayer, 'border-edge-block-cooldown_clock'),
      'border-edge-block-cooldown_clock',
    );
    expect(collectTexts(hint)).toContain('3 天');

    // 全城档 44px 圆（半径 22px）内应命中接口，超出则不命中
    const pos = mustFind(overlay.getPortScreenPosition('pair_N', 'rail'), 'pair_N:rail pos');
    const hit = overlay.hitTestPort(pos.x + 15, pos.y - 10);
    expect(hit?.port.pairId).toBe('pair_N');
    expect(hit?.port.kind).toBe('rail');
    expect(overlay.hitTestPort(pos.x + 40, pos.y + 40)).toBeNull();
    overlay.destroy();
  });
});
