import {
  type IntersectionConversionPreview,
  type RoundaboutSiteReason,
  tileIndexOf,
  upsertFacility,
} from '@city-link/sim';
import type { ButtonContainer } from '@pixi/ui';
import type { FederatedPointerEvent } from 'pixi.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { GALLERY_FIXED_TIME } from '../../gallery/fixtures';
import {
  createTransportCity,
  draftBusLine,
  type TilePoint,
  type TransportCity,
} from '../../gallery/transport-city';
import { addRoadLine } from '../../gallery/zone-showcase';
import { RoadLayer } from '../../render/road-layer';
import { collectTexts, findByLabel, installMockCanvasAdapter, pressButton } from '../test-helpers';
import { CANCEL_HOLD_DURATION_MS } from './build-bubbles';
import type { CityScreenView } from './city-screen';
import { createIntersectionBubbleContent, formatIntersectionBubble } from './intersection-bubble';
import { formatPriceBubbleModel } from './price-bubble-model';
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

const OPEN_JUNCTION: TilePoint = [34, 76];
const OPEN_TILE = tileIndexOf(...OPEN_JUNCTION);
const BUILT_UP_JUNCTION: TilePoint = [26, 60];
const ON_ROUNDABOUT = '此处是环岛，先换成红绿灯';

const SIGNAL: IntersectionConversionPreview = {
  tileIndex: 1,
  currentKind: 'signal',
  nextKind: 'roundabout',
  cost: 60_000,
  footprintTiles: [],
  expropriatedBuildingIds: [],
  expropriatedPopulation: 0,
};

const SITE_NOTES: readonly (readonly [RoundaboutSiteReason, string])[] = [
  ['NEAR_MAP_EDGE', '靠近城市边缘，放不下'],
  ['NOT_FLAT', '旁边有坡，放不下'],
  ['HAS_WATER', '旁边有水，放不下'],
  ['HAS_OTHER_ROAD', '旁边有别的路，放不下'],
  ['HAS_RAIL', '旁边有铁路，放不下'],
  ['HAS_PUBLIC_BUILDING', '旁边有公共建筑，放不下'],
  ['OVERLAPS_ROUNDABOUT', '旁边有别的环岛，放不下'],
  ['JUNCTIONS_TOO_CLOSE', '两个路口太近，放不下'],
  ['OFF_TILE_CENTER', '路口不在格子中间，放不下'],
];

let restoreCanvas: () => void;

beforeAll(() => {
  restoreCanvas = installMockCanvasAdapter();
});

afterAll(() => {
  restoreCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('路口气泡写什么', () => {
  it('红绿灯、占地上没有楼', () => {
    expect(formatIntersectionBubble(SIGNAL)).toEqual({
      kind: 'signal',
      title: '红绿灯',
      note: null,
      buttonLabel: '换成 环岛 · ¥600',
      canPress: true,
    });
  });

  it('红绿灯、占地上有楼', () => {
    const conversion = { ...SIGNAL, expropriatedBuildingIds: [3, 5], expropriatedPopulation: 86 };
    expect(formatIntersectionBubble(conversion)).toMatchObject({
      note: { text: '拆 2 栋楼，搬走 86 人', tone: 'danger' },
      canPress: true,
    });
  });

  it.each(SITE_NOTES)('放不下 %s', (siteReason, text) => {
    const failure = { ok: false, errorCode: 'ROUNDABOUT_BLOCKED', siteReason } as const;
    expect(formatIntersectionBubble({ ...SIGNAL, failure })).toMatchObject({
      note: { text, tone: 'reason' },
      buttonLabel: '换成 环岛 · ¥600',
      canPress: false,
    });
  });

  it('环岛换回红绿灯', () => {
    const conversion = {
      ...SIGNAL,
      currentKind: 'roundabout',
      nextKind: 'signal',
      cost: 10_000,
    } as const;
    expect(formatIntersectionBubble(conversion)).toEqual({
      kind: 'roundabout',
      title: '环岛',
      note: null,
      buttonLabel: '换成 红绿灯 · ¥100',
      canPress: true,
    });
  });

  it('钱不够时按钮是灰的，按了没反应', () => {
    const failure = { ok: false, errorCode: 'INSUFFICIENT_FUNDS' } as const;
    const onConvert = vi.fn();
    const { content } = createIntersectionBubbleContent({ ...SIGNAL, failure }, onConvert);
    const button = findByLabel(content, 'intersection-toggle-button') as ButtonContainer | null;
    expect(button?.enabled).toBe(false);
    pressButton(button);
    expect(onConvert).not.toHaveBeenCalled();
    expect(findByLabel(content, 'intersection-note-text')).toBeNull();
    content.destroy({ children: true });
  });
});

/** 在一座真的城里点地图、按按钮。 */
class Player {
  readonly screen: CityScreenView;

  constructor(city: TransportCity, focus: TilePoint) {
    this.screen = city.mount({ focus });
  }

  private get host() {
    const { buildHost } = this.screen;
    if (!buildHost) throw new Error('地图还没准备好');
    return buildHost;
  }

  get bubbleTexts(): string[] {
    return collectTexts(this.host.bubbleLayer);
  }

  get allTexts(): string[] {
    return collectTexts(this.screen.view);
  }

  find(label: string): ButtonContainer | null {
    return findByLabel(this.screen.view, label) as ButtonContainer | null;
  }

  open([x, y]: TilePoint): void {
    expect(this.host.openInspectBubbleAtTile(tileIndexOf(x, y))).toBe(true);
  }

  tapMap([tileX, tileY]: TilePoint): void {
    const at = { screenX: 195, screenY: 420, worldX: 0, worldY: 0 };
    this.host.handleMapTap({ ...at, tileX, tileY, inEdgeGuardZone: false });
  }

  press(label: string): void {
    const button = this.find(label);
    expect(button?.enabled).toBe(true);
    pressButton(button);
  }

  holdCancel(): void {
    const event = { pointerId: 1, global: { x: 0, y: 0 }, stopPropagation: () => undefined };
    this.find('construction-cancel-hold-button')?.emit(
      'pointerdown',
      event as unknown as FederatedPointerEvent,
    );
    this.screen.tickFrame(CANCEL_HOLD_DURATION_MS);
  }
}

/** 示范城：城里的路口四周有楼，城南空地上的路口没有。 */
function openCity() {
  const setSelectedJunction = vi.spyOn(RoadLayer.prototype, 'setSelectedJunction');
  const city = createTransportCity({ metrics: METRICS });
  const [x, y] = OPEN_JUNCTION;
  addRoadLine(city.state, { x0: x - 7, y0: y, x1: x + 7, y1: y });
  addRoadLine(city.state, { x0: x, y0: y - 7, x1: x, y1: y + 7 });
  city.session.notifyStateMutated(undefined, undefined, { refreshDerived: true });
  /** 地图上亮着的路口现在是哪种；没有选中路口时是 null。 */
  const highlightedKind = () => setSelectedJunction.mock.lastCall?.[0]?.currentKind ?? null;
  return { ...city, highlightedKind };
}

function addParkBeside({ state }: TransportCity, [x, y]: TilePoint): void {
  upsertFacility(state, {
    id: 9_001,
    kind: 'park',
    subtype: 'park',
    level: 1,
    anchorX: x + 1,
    anchorY: y + 1,
    width: 1,
    depth: 1,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

describe('点路口的气泡和地图', () => {
  it('没有楼时按下马上变成环岛，气泡和地图跟着换；撤销后变回来', () => {
    const city = openCity();
    const player = new Player(city, OPEN_JUNCTION);
    const { money } = city.state;
    player.tapMap(OPEN_JUNCTION);
    expect(player.bubbleTexts).toEqual(['红绿灯', '换成 环岛 · ¥600']);
    expect(city.highlightedKind()).toBe('signal');

    player.press('intersection-toggle-button');
    expect(player.bubbleTexts).toEqual(['环岛', '换成 红绿灯 · ¥100']);
    expect(city.highlightedKind()).toBe('roundabout');
    expect(city.state.money).toBe(money - 60_000);

    player.press('build-undo-button');
    expect(player.bubbleTexts).toEqual(['红绿灯', '换成 环岛 · ¥600']);
    expect(city.highlightedKind()).toBe('signal');
    expect(city.state.money).toBe(money);
    player.screen.destroy();
  });

  it('有楼时按下变成工地的气泡，撤销后回到路口的气泡', () => {
    const city = openCity();
    const player = new Player(city, BUILT_UP_JUNCTION);
    player.open(BUILT_UP_JUNCTION);
    expect(player.bubbleTexts[1]).toMatch(/^拆 \d+ 栋楼，搬走 \d+ 人$/);
    player.press('intersection-toggle-button');
    expect(player.bubbleTexts).toContain('路口换环岛');
    expect(player.bubbleTexts).toContain('⏱ 02:00');
    expect(city.highlightedKind()).toBeNull();

    player.press('build-undo-button');
    expect(player.bubbleTexts[0]).toBe('红绿灯');
    expect(city.highlightedKind()).toBe('signal');
    player.screen.destroy();
  });

  it('按住 1 秒取消工地后气泡关掉，路口还是红绿灯', () => {
    const city = openCity();
    const tile = tileIndexOf(...BUILT_UP_JUNCTION);
    city.controller.toggleBuiltIntersectionKind(tile, GALLERY_FIXED_TIME - 15_000);
    const player = new Player(city, BUILT_UP_JUNCTION);
    const { money } = city.state;
    player.open(BUILT_UP_JUNCTION);
    expect(player.bubbleTexts.join()).toContain('¥525');
    player.holdCancel();
    expect(city.state.money).toBe(money + 52_500);
    expect(player.bubbleTexts).toEqual([]);
    player.open(BUILT_UP_JUNCTION);
    expect(player.bubbleTexts[0]).toBe('红绿灯');
    player.screen.destroy();
  });

  it('气泡开着时旁边盖了公共建筑，按下不扣钱，换成放不下的原因', () => {
    const city = openCity();
    const player = new Player(city, OPEN_JUNCTION);
    player.open(OPEN_JUNCTION);
    const { money } = city.state;
    addParkBeside(city, OPEN_JUNCTION);
    player.press('intersection-toggle-button');
    expect(city.state.money).toBe(money);
    expect(player.bubbleTexts).toEqual(['红绿灯', '旁边有公共建筑，放不下', '换成 环岛 · ¥600']);
    expect(player.find('intersection-toggle-button')?.enabled).toBe(false);
    player.screen.destroy();
  });

  it('改点别的地方后，路口不再亮着', () => {
    const city = openCity();
    const player = new Player(city, OPEN_JUNCTION);
    player.open(OPEN_JUNCTION);
    player.open([OPEN_JUNCTION[0] + 4, OPEN_JUNCTION[1]]);
    expect(city.highlightedKind()).toBeNull();
    player.screen.destroy();
  });
});

describe('修路时点路口图标', () => {
  it('放不下环岛时冒出原因，类型不变', () => {
    const city = openCity();
    const junction: TilePoint = [30, 76];
    addParkBeside(city, junction);
    const player = new Player(city, junction);
    city.controller.selectTool('two_lane');
    city.controller.beginStroke(30, 71);
    city.controller.updateStroke(30, 81);
    city.controller.endStroke();
    const marker = {
      tileIndex: tileIndexOf(...junction),
      kind: 'signal',
      valid: true,
      screenX: 0,
      screenY: 0,
    } as const;
    vi.spyOn(RoadLayer.prototype, 'hitTestPreviewIntersection').mockReturnValue(marker);
    player.tapMap(junction);
    expect(player.allTexts).toContain('旁边有公共建筑，放不下');
    const { roadPreview } = city.controller.getSnapshot();
    expect(roadPreview?.intersections.map(({ kind }) => kind)).toEqual(['signal']);
    player.screen.destroy();
  });
});

describe('在环岛占着的格子上建造时写的原因', () => {
  function openRoundaboutCity(): TransportCity {
    const city = openCity();
    expect(city.controller.toggleBuiltIntersectionKind(OPEN_TILE, GALLERY_FIXED_TIME).ok).toBe(
      true,
    );
    return city;
  }

  function errorTextOf({ controller }: TransportCity): string | null | undefined {
    return formatPriceBubbleModel(controller.getSnapshot())?.errorText;
  }

  it.each(['two_lane', 'rail_track'] as const)('画 %s', (tool) => {
    const city = openRoundaboutCity();
    city.controller.selectTool(tool);
    city.controller.beginStroke(36, 80);
    city.controller.updateStroke(36, 77);
    city.controller.endStroke();
    expect(errorTextOf(city)).toBe(ON_ROUNDABOUT);
  });

  it('放派出所', () => {
    const city = openRoundaboutCity();
    city.controller.selectTool('police_station');
    city.controller.setFacilityPlacementAnchor(36, 78);
    expect(errorTextOf(city)).toBe(ON_ROUNDABOUT);
  });

  it('点公交站时冒出原因，不放站', () => {
    const city = openRoundaboutCity();
    const player = new Player(city, OPEN_JUNCTION);
    draftBusLine(city, []);
    player.tapMap([35, 76]);
    expect(player.allTexts).toContain(ON_ROUNDABOUT);
    expect(city.controller.getSnapshot().busPreview?.stops ?? []).toEqual([]);
    player.screen.destroy();
  });
});
