import type { SyncTransitLine } from '@city-link/protocol';
import { listRailSegments, listTransitLines, SIM_MAP_SIZE, tileIndexOf } from '@city-link/sim';
import type { ButtonContainer } from '@pixi/ui';
import type { FederatedPointerEvent } from 'pixi.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GALLERY_FIXED_TIME } from '../../gallery/fixtures';
import {
  createTransportCity,
  draftBusLine,
  draftRail,
  draftRailStation,
  runTraffic,
  type TilePoint,
  type TransportCity,
} from '../../gallery/transport-city';
import type { MapTapEvent } from '../../render/map-gesture';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import type { CityBuildHostHandle } from './city-build-host';
import type { CityScreenView } from './city-screen';
import type { UiLayoutMetrics } from './types';

const METRICS: UiLayoutMetrics = {
  width: 390,
  height: 844,
  top: 47,
  bottom: 34,
  capsuleRight: 95,
  capsuleTop: 51,
  capsuleBottom: 83,
  safeAreaTop: 47,
};

const HOUR_MS = 3_600_000;
const HOLD_MS = 1_000;
const MAIN_ROAD_Y = 54;
const RAIL_Y = 43;

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

function mapEvent([tileX, tileY]: TilePoint): MapTapEvent {
  return {
    screenX: 195,
    screenY: 420,
    worldX: 0,
    worldY: 0,
    tileX,
    tileY,
    inEdgeGuardZone: false,
  };
}

/** 像玩家一样操作一座真的城：点卡片、点地图、拖线、按按钮。 */
class Player {
  readonly screen: CityScreenView;
  private readonly city: TransportCity;
  private nowMs = GALLERY_FIXED_TIME;

  constructor(city: TransportCity, level = 8) {
    this.city = city;
    this.screen = city.mount({ level, money: 1_000_000_000, focus: [32, MAIN_ROAD_Y] });
  }

  private get host(): CityBuildHostHandle {
    const { buildHost } = this.screen;
    if (!buildHost) throw new Error('城市屏没有建造宿主');
    return buildHost;
  }

  get texts(): string {
    return collectTexts(this.screen.view).join(' ');
  }

  has(label: string): boolean {
    return findByLabel(this.screen.view, label) !== null;
  }

  press(label: string): void {
    const button = findByLabel(this.screen.view, label) as ButtonContainer | null;
    if (!button) throw new Error(`画面上没有 ${label}`);
    pressButton(button);
  }

  pickTool(category: 'roads' | 'transit', tool: string): void {
    this.host.openTray(category);
    const card = findByLabel(this.screen.view, `build-card-${tool}`);
    if (!card) throw new Error(`托盘里没有 ${tool}`);
    const event = { global: { x: 0, y: 0 } } as unknown as FederatedPointerEvent;
    card.emit('pointerdown', event);
    card.emit('pointerup', event);
  }

  tapMap(point: TilePoint): void {
    this.host.handleMapTap(mapEvent(point));
  }

  drag(from: TilePoint, to: TilePoint): void {
    this.host.handleStrokeStart(mapEvent(from));
    this.host.handleStrokeMove(mapEvent(to));
    this.host.handleStrokeEnd(mapEvent(to));
  }

  waitForWork(): void {
    this.nowMs += HOUR_MS;
    this.city.session.stepFrame(this.nowMs);
  }

  /** 按 ✓、退出建造，再等到完工。 */
  confirm(): void {
    this.press('build-preview-confirm');
    this.city.controller.exitBuildMode();
    this.waitForWork();
  }

  startHold(label: string): void {
    const event = { pointerId: 1, stopPropagation: () => undefined };
    findByLabel(this.screen.view, label)?.emit(
      'pointerdown',
      event as unknown as FederatedPointerEvent,
    );
  }

  keepHolding(ms: number): void {
    this.host.tickFrame(ms);
  }
}

function onlyLine({ state }: TransportCity): SyncTransitLine {
  const [line, ...others] = listTransitLines(state);
  if (!line || others.length > 0) throw new Error('应当正好有一条线');
  return line;
}

const at = ([x, y]: TilePoint): number => tileIndexOf(x, y, SIM_MAP_SIZE);

describe('从点击到显示：铁路、公交和地铁', () => {
  it('拖出铁路、放货运站和客运站，再点开铁路和车站的气泡', () => {
    const city = createTransportCity({ metrics: METRICS });
    const player = new Player(city);
    player.pickTool('roads', 'rail_track');
    player.drag([20, RAIL_Y], [50, RAIL_Y]);
    expect(player.texts).toContain('每天');
    player.confirm();
    expect(listRailSegments(city.state)).toHaveLength(1);

    for (const [tool, point] of [
      ['rail_freight_station', [28, RAIL_Y]],
      ['rail_passenger_station', [44, RAIL_Y]],
    ] as const) {
      city.controller.selectTool(tool);
      player.tapMap(point);
      player.confirm();
    }
    const subtypes = [...city.state.facilities.values()].map(({ subtype }) => subtype);
    expect(subtypes).toEqual(
      expect.arrayContaining(['rail_freight_station', 'rail_passenger_station']),
    );

    player.tapMap([37, RAIL_Y]);
    expect(player.has('rail-bubble-content')).toBe(true);
    expect(player.texts).toContain('每天 0 趟');
    player.tapMap([37, RAIL_Y]);
    expect(player.has('rail-bubble-content')).toBe(false);

    player.tapMap([44, RAIL_Y]);
    expect(player.texts).toContain('客运站');
    expect(player.has('broken-link-badge')).toBe(true);
  });

  it('依次点站开公交线，点站看到线路，改线路后站数变了，按住 1 秒拆掉', () => {
    const city = createTransportCity({ metrics: METRICS });
    const player = new Player(city);
    player.pickTool('transit', 'bus_line');
    player.tapMap([20, MAIN_ROAD_Y]);
    player.tapMap([38, MAIN_ROAD_Y]);
    expect(player.texts).toContain('2 站');
    player.confirm();
    const { id } = onlyLine(city);

    player.tapMap([38, MAIN_ROAD_Y]);
    expect(player.texts).toContain('公交 1 号线');
    player.press('transit-line-edit-button');
    player.tapMap([46, MAIN_ROAD_Y]);
    expect(player.texts).toContain('3 站');
    player.confirm();
    expect(onlyLine(city)).toMatchObject({
      id,
      stops: ([20, 38, 46] as const).map((x) => at([x, MAIN_ROAD_Y])),
    });

    player.tapMap([46, MAIN_ROAD_Y]);
    player.startHold('transit-line-demolish-hold-button');
    player.keepHolding(HOLD_MS / 2);
    expect(onlyLine(city).status).toBe('active');
    expect(player.has('transit-stop-bubble-content')).toBe(true);
    player.keepHolding(HOLD_MS / 2);
    expect(player.has('transit-stop-bubble-content')).toBe(false);
    player.waitForWork();
    expect(listTransitLines(city.state)).toHaveLength(0);
  });

  it('拖出地铁，完工后点站打开地铁线路的气泡', () => {
    const city = createTransportCity({ metrics: METRICS });
    const player = new Player(city);
    player.pickTool('transit', 'metro_line');
    player.drag([22, 58], [38, 58]);
    expect(player.texts).toContain('2 站');
    player.confirm();
    expect(onlyLine(city)).toMatchObject({ mode: 'metro', number: 1 });
    player.tapMap([22, 58]);
    expect(player.texts).toContain('地铁 1 号线');
  });

  it('等级不够时点铁路卡只冒解锁提示，不进入画线', () => {
    const city = createTransportCity({ metrics: METRICS });
    const player = new Player(city, 2);
    player.pickTool('roads', 'rail_track');
    expect(player.texts).toContain('Lv3 解锁');
    expect(city.controller.getSnapshot().activeTool).toBeNull();
  });

  it('钱不够时写出差多少，✓ 按不动', () => {
    const city = createTransportCity({ metrics: METRICS });
    draftRail(city, [20, RAIL_Y], [50, RAIL_Y]);
    const screen = city.mount({ money: 1_000, focus: [32, RAIL_Y] });
    expect(collectTexts(screen.view).join(' ')).toContain('差 ¥');
    pressButton(findByLabel(screen.view, 'build-preview-confirm') as ButtonContainer);
    expect(listRailSegments(city.state)).toHaveLength(0);
  });
});

describe('拆除时的提示', () => {
  it('拆掉有站的路时写会暂停几条公交线', () => {
    const city = createTransportCity({ metrics: METRICS });
    draftBusLine(city, [
      [20, MAIN_ROAD_Y],
      [38, MAIN_ROAD_Y],
    ]);
    city.commitAndFinish();
    city.controller.selectTool('demolish');
    const player = new Player(city);
    player.tapMap([38, MAIN_ROAD_Y]);
    expect(player.texts).toContain('会暂停 1 条公交线');
  });

  it('铁轨上有车站时写先拆车站，按“拆”没有用', () => {
    const city = createTransportCity({ metrics: METRICS });
    draftRail(city, [20, RAIL_Y], [50, RAIL_Y]);
    city.commitAndFinish();
    draftRailStation(city, 'rail_freight_station', [28, RAIL_Y]);
    city.commitAndFinish();
    city.controller.selectTool('demolish');
    const player = new Player(city);
    player.tapMap([40, RAIL_Y]);
    expect(player.texts).toContain('先拆车站');
    player.press('demolish-confirm-button');
    player.waitForWork();
    expect(listRailSegments(city.state)).toHaveLength(1);
  });
});

describe('交通视图和车流去向', () => {
  it('切到公交客流和货运分项；4 级以前公交客流锁着', () => {
    const city = createTransportCity({ metrics: METRICS });
    runTraffic(city);
    const player = new Player(city, 3);
    const { screen } = player;
    screen.openServiceDataView('traffic', { source: 'view-tray' });
    expect(player.has('service-view-legend-traffic')).toBe(true);
    player.press('traffic-tab-transit');
    expect(screen.getServiceDataViewState().trafficSubMode).toBe('all');
    expect(player.texts).toContain('Lv4 解锁');
    player.press('traffic-tab-freight');
    expect(screen.getServiceDataViewState().trafficSubMode).toBe('freight');
    expect(player.has('service-view-legend-traffic')).toBe(false);
  });

  it('从住宅的气泡进入车流去向，返回时回到这栋楼的气泡', () => {
    const city = createTransportCity({ metrics: METRICS });
    runTraffic(city);
    const home = [...city.state.buildings.values()].find(({ type }) => type === 'residential');
    if (!home) throw new Error('示范城里没有住宅');
    const player = new Player(city);
    player.tapMap([home.anchorX, home.anchorY]);
    player.press('building-inspect-traffic-button');
    expect(player.has('traffic-flow-view')).toBe(true);
    expect(player.texts).toContain('这栋住宅的车');
    player.press('traffic-flow-back');
    expect(player.has('traffic-flow-view')).toBe(false);
    expect(player.has('building-inspect-traffic-button')).toBe(true);
  });
});
