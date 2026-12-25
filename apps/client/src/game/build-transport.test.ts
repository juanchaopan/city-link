import {
  addRoadSegment,
  listRailSegments,
  listTransitLines,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertRailSegment,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { type BuildController, createBuildController } from './build-controller';
import type { BuildSyncBatchInput } from './build-sync-input';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';
import { findRailCrossingSites } from './rail-crossing-sites';
import { classifyTrafficLoad } from './traffic-load-levels';

type Point = readonly [number, number];

const START_MS = 10_000;
/** 比造一条短线的工期长得多。 */
const LONG_AFTER_MS = 100_000_000;
const TOP_LEVEL = 8;
const ROAD_Y = 40;

interface City {
  readonly session: CitySimSession;
  readonly controller: BuildController;
  readonly batches: BuildSyncBatchInput[];
  now: number;
}

const at = (x: number, y: number): number => tileIndexOf(x, y, SIM_MAP_SIZE);

function rowTiles(x0: number, x1: number, y: number): number[] {
  return Array.from({ length: x1 - x0 + 1 }, (_, i) => at(x0 + i, y));
}

function columnTiles(x: number, y0: number, y1: number): number[] {
  return Array.from({ length: y1 - y0 + 1 }, (_, i) => at(x, y0 + i));
}

function createCity(level = TOP_LEVEL): City {
  const session = createCitySimSession({
    terrain: {
      size: SIM_MAP_SIZE,
      heights: new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1)).fill(1),
      surface: new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE),
    },
    enableHourlyPipeline: false,
    level,
    money: 1_000_000_000,
  });
  const batches: BuildSyncBatchInput[] = [];
  const city: City = {
    session,
    batches,
    now: START_MS,
    controller: createBuildController({
      session,
      syncController: { enqueueLocalChanges: (input) => batches.push(input) },
      nowMs: () => city.now,
    }),
  };
  return city;
}

function addRoad(city: City, x0: number, x1: number, y: number): void {
  addRoadSegment(city.session.getState(), {
    grade: 'two_lane',
    elevated: false,
    tiles: rowTiles(x0, x1, y),
  });
}

function drag(controller: BuildController, [x0, y0]: Point, [x1, y1]: Point): void {
  controller.beginStroke(x0, y0);
  controller.updateStroke(x1, y1);
  controller.endStroke();
}

function waitForCompletion(city: City): void {
  city.now += LONG_AFTER_MS;
  city.session.stepFrame(city.now);
}

function lineIds(city: City): number[] {
  return listTransitLines(city.session.getState()).map(({ id }) => id);
}

function lastBatch(city: City): BuildSyncBatchInput {
  const batch = city.batches[city.batches.length - 1];
  if (!batch) throw new Error('没有上报过改动');
  return batch;
}

/** 直接放上几条建好的铁轨。 */
function addRails(city: City, paths: readonly number[][]): void {
  paths.forEach((tiles, i) => {
    upsertRailSegment(city.session.getState(), { id: 700 + i, tiles, length: tiles.length });
  });
}

/** 点铁轨上的一格，返回选中的一段。 */
function tapRail({ controller }: City, tile: number): readonly number[] {
  const rail = controller.inspectTransport(tile);
  if (rail?.kind !== 'rail') throw new Error('没有点到铁轨');
  return rail.sectionTiles;
}

/** 在一条横路上开一条两站的公交线，等它完工。 */
function openBusLine(city: City): number {
  addRoad(city, 10, 40, ROAD_Y);
  city.controller.selectTool('bus_line');
  city.controller.tapTransitTile(14, ROAD_Y);
  city.controller.tapTransitTile(30, ROAD_Y);
  expect(city.controller.confirmPreview(city.now).ok).toBe(true);
  waitForCompletion(city);
  const [lineId] = lineIds(city);
  if (lineId === undefined) throw new Error('线路没有建成');
  return lineId;
}

describe('铁路和车站的建造', () => {
  it('拖出铁路虚影，确认后上报铁轨，撤销后铁轨消失', () => {
    const city = createCity();
    const { controller } = city;
    expect(controller.selectTool('rail_track').ok).toBe(true);
    drag(controller, [10, 10], [20, 10]);
    const snapshot = controller.getSnapshot();
    expect(snapshot.roadPreview).toBeNull();
    expect(snapshot.railPreview?.pathTiles).toEqual(rowTiles(10, 20, 10));
    expect(snapshot.handles.map(({ role }) => role)).toEqual(['start', 'end']);

    expect(controller.appendSegmentFromEndpoint('end', 25, 15)?.pathTiles).toHaveLength(16);
    expect(controller.confirmPreview(city.now).ok).toBe(true);
    expect(lastBatch(city).changes?.railsUpsert).toHaveLength(1);
    expect(controller.getSnapshot().railPreview).toBeNull();

    expect(controller.undoLast(city.now + 1_000).ok).toBe(true);
    expect(listRailSegments(city.session.getState())).toHaveLength(0);
    expect(controller.getActiveUndo(city.now + 1_000)).toBeNull();
  });

  it('等级不够时选不了，返回要几级', () => {
    const { controller } = createCity(1);
    for (const tool of ['rail_track', 'rail_freight_station', 'bus_line', 'metro_line'] as const) {
      expect(controller.selectTool(tool)).toMatchObject({ ok: false, errorCode: 'LEVEL_LOCKED' });
    }
    expect(controller.getSnapshot().activeTool).toBeNull();
  });

  it('车站放在铁轨上，方向跟着铁轨；不在铁轨上时不能确认', () => {
    const city = createCity();
    const { controller } = city;
    controller.selectTool('rail_track');
    drag(controller, [50, 40], [50, 70]);
    controller.confirmPreview(city.now);
    waitForCompletion(city);

    controller.selectTool('rail_passenger_station');
    expect(controller.setRailStationAnchor(80, 80)?.canConfirm).toBe(false);
    const preview = controller.setRailStationAnchor(50, 50);
    expect(preview).toMatchObject({ valid: true, canConfirm: true });
    expect(preview?.rect.depth).toBeGreaterThan(preview?.rect.width ?? Infinity);
    expect(controller.confirmPreview(city.now).ok).toBe(true);
    expect(lastBatch(city).changes?.objectsUpsert).toHaveLength(1);
  });

  it('点铁路线段时只选中两个端点之间的一段，拆掉以后铁轨消失', () => {
    const city = createCity();
    const { controller } = city;
    controller.selectTool('rail_track');
    drag(controller, [10, 10], [20, 10]);
    controller.confirmPreview(city.now);
    waitForCompletion(city);
    const sectionTiles = tapRail(city, at(15, 10));
    expect(sectionTiles).toEqual(rowTiles(10, 20, 10));
    controller.selectTool('demolish');
    expect(controller.selectDemolishTargets({ railTiles: sectionTiles }).valid).toBe(true);
    expect(controller.confirmDemolish(city.now).ok).toBe(true);
    waitForCompletion(city);
    expect(listRailSegments(city.session.getState())).toHaveLength(0);
  });

  it('两条铁轨交叉时只选中交汇点一侧的一段，点在交汇点上也只选一段', () => {
    const city = createCity();
    addRails(city, [columnTiles(15, 5, 15), rowTiles(10, 20, 10)]);
    expect(tapRail(city, at(12, 10))).toEqual(rowTiles(10, 15, 10));
    expect(tapRail(city, at(18, 10))).toEqual(rowTiles(15, 20, 10));
    expect(tapRail(city, at(15, 10))).toEqual(rowTiles(10, 15, 10));
  });

  it('闭合的一圈从哪一格开始存，不影响点选', () => {
    const city = createCity();
    const ring = [
      ...rowTiles(10, 20, 10),
      ...columnTiles(20, 11, 20),
      ...rowTiles(10, 19, 20).reverse(),
      ...columnTiles(10, 10, 19).reverse(),
    ];
    // 岔出去的两条铁轨在东西两边各接出一个交汇点，圈的接头在西北角
    addRails(city, [ring, rowTiles(20, 25, 15), rowTiles(5, 10, 15)]);
    const north = tapRail(city, at(15, 10));
    expect(north).toHaveLength(21);
    expect(new Set([north[0], north[north.length - 1]])).toEqual(new Set([at(10, 15), at(20, 15)]));
    expect(tapRail(city, at(10, 12))).toEqual(north);
  });
});

describe('公交线的建造', () => {
  it('点路面放站，点已放的站删掉它，点第一站成环，点空处保留已放的站', () => {
    const city = createCity();
    addRoad(city, 10, 40, ROAD_Y);
    const { controller } = city;
    controller.selectTool('bus_line');
    expect(controller.tapTransitTile(12, ROAD_Y)).toEqual({ kind: 'added' });
    expect(controller.getSnapshot().busPreview?.canConfirm).toBe(false);
    controller.tapTransitTile(20, ROAD_Y);
    expect(controller.getSnapshot().busPreview?.canConfirm).toBe(true);
    controller.tapTransitTile(30, ROAD_Y);
    expect(controller.tapTransitTile(20, ROAD_Y)).toEqual({ kind: 'removed' });
    controller.tapTransitTile(20, ROAD_Y);
    expect(controller.tapTransitTile(12, ROAD_Y)).toEqual({ kind: 'loop_closed' });
    expect(controller.getSnapshot().transitDraft?.loop).toBe(true);
    expect(controller.tapTransitTile(12, ROAD_Y)).toEqual({ kind: 'loop_opened' });
    const placedStops = [at(12, ROAD_Y), at(30, ROAD_Y), at(20, ROAD_Y)];
    expect(controller.tapTransitTile(80, 80)).toEqual({ kind: 'editing_ended' });
    expect(controller.getSnapshot().transitDraft?.stops).toEqual(placedStops);
    expect(controller.tapTransitTile(36, ROAD_Y)).toEqual({ kind: 'added' });
    expect(controller.getSnapshot().transitDraft?.stops).toEqual([...placedStops, at(36, ROAD_Y)]);
  });

  it('走不通的站不落下，在上一站提示断链', () => {
    const city = createCity();
    addRoad(city, 10, 20, ROAD_Y);
    addRoad(city, 60, 70, ROAD_Y);
    const { controller } = city;
    controller.selectTool('bus_line');
    controller.tapTransitTile(14, ROAD_Y);
    expect(controller.tapTransitTile(64, ROAD_Y, 777)).toEqual({
      kind: 'rejected',
      rejection: { reason: 'no_route', tile: at(14, ROAD_Y), startedAt: 777 },
    });
    expect(controller.getSnapshot().transitDraft?.stops).toEqual([at(14, ROAD_Y)]);
  });

  it('改线带着原来的站进入编辑，确认后还是同一条线', () => {
    const city = createCity();
    const lineId = openBusLine(city);
    const { controller } = city;
    expect(controller.startTransitLineEdit(lineId)).toEqual({ ok: true });
    expect(controller.getSnapshot().transitDraft).toMatchObject({
      lineId,
      stops: [at(14, ROAD_Y), at(30, ROAD_Y)],
    });
    controller.tapTransitTile(36, ROAD_Y);
    expect(controller.confirmPreview(city.now).ok).toBe(true);
    expect(lineIds(city)).toEqual([lineId]);
    expect(controller.startTransitLineEdit(lineId)).toEqual({ ok: false, errorCode: 'LINE_BUSY' });
    expect(controller.startTransitLineEdit(9_999)).toMatchObject({ errorCode: 'LINE_NOT_FOUND' });
  });

  it('拆线上报到线路里，不会当成铁轨；10 秒内能撤销', () => {
    const city = createCity();
    const lineId = openBusLine(city);
    const { controller } = city;
    expect(controller.demolishTransitLine(lineId, city.now).ok).toBe(true);
    expect(lastBatch(city).changes?.railsRemove ?? []).toEqual([]);
    expect(controller.undoLast(city.now + 5_000).ok).toBe(true);
    expect(lineIds(city)).toEqual([lineId]);

    city.now += 20_000;
    expect(controller.demolishTransitLine(lineId, city.now).ok).toBe(true);
    city.now += LONG_AFTER_MS;
    const { syncChanges } = city.session.stepFrame(city.now);
    expect(lineIds(city)).toEqual([]);
    const reported = [lastBatch(city).changes, syncChanges];
    expect(reported.flatMap((changes) => changes?.transitLinesRemove ?? [])).toContain(lineId);
    expect(reported.flatMap((changes) => changes?.railsRemove ?? [])).toEqual([]);
  });

  it('点站查到停在这里的线路', () => {
    const city = createCity();
    const lineId = openBusLine(city);
    const stop = city.controller.inspectTransport(at(14, ROAD_Y));
    if (stop?.kind !== 'transit_stop') throw new Error('没有点到公交站');
    expect(stop).toMatchObject({ mode: 'bus', stopTile: at(14, ROAD_Y) });
    expect(stop.lines.map(({ line, name }) => [line.id, name])).toEqual([[lineId, '公交 1 号线']]);
    expect(city.controller.inspectTransport(at(15, ROAD_Y))).toBeNull();
  });
});

describe('地铁线的建造', () => {
  it('拖出走向时两端自动放站，线上再点加站、点站删掉', () => {
    const city = createCity();
    const { controller } = city;
    controller.selectTool('metro_line');
    expect(controller.getSnapshot().undergroundVisible).toBe(true);
    drag(controller, [100, 100], [130, 100]);
    expect(controller.getSnapshot().metroPreview?.stations).toHaveLength(2);
    expect(controller.tapTransitTile(115, 100)).toEqual({ kind: 'added' });
    expect(controller.getSnapshot().metroPreview?.stations).toHaveLength(3);
    expect(controller.tapTransitTile(115, 100)).toEqual({ kind: 'removed' });
    expect(controller.tapTransitTile(100, 100)).toEqual({ kind: 'ignored' });
    expect(controller.confirmPreview(city.now).ok).toBe(true);
    expect(lineIds(city)).toHaveLength(1);
    controller.exitBuildMode();
    expect(controller.getSnapshot().undergroundVisible).toBe(false);
  });

  it('取消工地后线和新站一起消失', () => {
    const city = createCity();
    const { controller } = city;
    controller.selectTool('metro_line');
    drag(controller, [100, 100], [130, 100]);
    controller.confirmPreview(city.now);
    const site = controller.inspectTile(at(100, 100), city.now);
    if (site?.kind !== 'construction') throw new Error('没有点到工地');
    expect(site.title).toBe('地铁 1 号线');
    expect(controller.cancelConstructionSite(site.constructionId, city.now + 60_000).ok).toBe(true);
    expect(lineIds(city)).toEqual([]);
    expect(city.session.getState().facilities.size).toBe(0);
  });

  it('把一头拖回另一头成环，满三站才能确认', () => {
    const { controller } = createCity();
    controller.selectTool('metro_line');
    drag(controller, [100, 100], [130, 100]);
    controller.appendSegmentFromEndpoint('end', 130, 130);
    controller.appendSegmentFromEndpoint('end', 100, 100);
    controller.tapTransitTile(130, 110);
    expect(controller.getSnapshot().metroPreview).toMatchObject({ loop: true, canConfirm: false });
    controller.tapTransitTile(115, 100);
    expect(controller.getSnapshot().metroPreview).toMatchObject({ loop: true, canConfirm: true });
  });
});

describe('道口位置和交通分档', () => {
  const rail = { id: 5, tiles: rowTiles(10, 14, 12) };
  const crossingRoad = (id: number, grade: 'two_lane' | 'highway', elevated = false) => ({
    id,
    grade,
    elevated,
    tiles: columnTiles(12, 10, 14),
  });

  it('和普通路平交；和地面高速相交时，不论谁的编号大，都是铁路跨过高速；高架下面没有道口', () => {
    const kindOf = (road: ReturnType<typeof crossingRoad>) =>
      findRailCrossingSites([rail], [road]).map(({ kind, x, y }) => [kind, x, y]);
    expect(kindOf(crossingRoad(1, 'two_lane'))).toEqual([['level', 12, 12]]);
    expect(kindOf(crossingRoad(1, 'highway'))).toEqual([['rail_over', 12, 12]]);
    expect(kindOf(crossingRoad(9, 'highway'))).toEqual([['rail_over', 12, 12]]);
    expect(kindOf(crossingRoad(1, 'highway', true))).toEqual([]);
  });

  it('两条斜线在四格中间相交时，道口或跨线桥落在半格上', () => {
    const slantRail = { id: 5, tiles: [at(10, 10), at(11, 11)] };
    const sitesWith = (road: ReturnType<typeof crossingRoad>) =>
      findRailCrossingSites([slantRail], [{ ...road, tiles: [at(11, 10), at(10, 11)] }]);
    const middle = { x: 10.5, y: 10.5 };
    expect(sitesWith(crossingRoad(1, 'two_lane'))).toMatchObject([{ kind: 'level', ...middle }]);
    expect(sitesWith(crossingRoad(9, 'highway'))).toMatchObject([{ kind: 'rail_over', ...middle }]);
  });

  it('70% 起变黄，超过 100% 才变红', () => {
    expect(classifyTrafficLoad(699, 1_000)).toBe('smooth');
    expect(classifyTrafficLoad(700, 1_000)).toBe('busy');
    expect(classifyTrafficLoad(1_000, 1_000)).toBe('busy');
    expect(classifyTrafficLoad(1_001, 1_000)).toBe('jammed');
    expect(classifyTrafficLoad(0, 0)).toBe('smooth');
    expect(classifyTrafficLoad(1, 0)).toBe('jammed');
  });
});
