import {
  cityCreateResultSchema,
  citySyncResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
} from '@city-link/protocol';
import type {
  CitySyncRequest,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncTransitLine,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  decodeVerifiedState,
  validateFacilityTerrain,
} from '@city-link/sim';
import type { VerifiedCityState } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer } from '../../../memory';
import { decodeTerrainView } from './terrain-cache';

const OPENID = 'openid-refund';
const START_MS = 1_700_000_000_000;
/** 一座站至少要付的钱；站压着森林时还要付清林费。 */
const STATION_COST = BALANCE_CONFIG_V1.money.transportInfra.metroStation.buildCost;
const STATION_COUNT = 3;

const NO_CHANGES: SyncChanges = {
  zonePatches: [],
  ...{ buildingsUpsert: [], buildingsRemove: [], roadsUpsert: [], roadsRemove: [] },
  ...{ railsUpsert: [], railsRemove: [], objectsUpsert: [], objectsRemove: [] },
  constructionsUpsert: [],
  constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
  clearedForestTiles: 0,
  opLogCount: 0,
  opLogDigest: '',
};

function present<T>(value: T | null | undefined): T {
  if (value === undefined || value === null) throw new Error('缺少测试数据');
  return value;
}

const cancel = (...cancelledIds: number[]): Pick<SyncChanges, 'constructionsCancel'> => ({
  constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] },
});

/** 一座够等级、有钱的城，和按顺序上报的客户端。 */
class SyncingCity {
  private readonly server = createMemoryServer({ now: () => START_MS });
  private cityId = '';
  private sessionId = '';
  private slotId = '';
  private syncSeq = 0;

  /** 开局的入账在第一次同步时到账，所以先空报一次，之后的资金只随改动变化。 */
  async open(): Promise<void> {
    await this.call({ action: 'enter' });
    await this.call({ action: 'privacy.agree', version: REQUIRED_PRIVACY_VERSION });
    const preview = slotPreviewResultSchema.parse(await this.call({ action: 'slot.preview' }));
    this.slotId = preview.current.slotId;
    const created = cityCreateResultSchema.parse(
      await this.call({ action: 'city.create', slotId: this.slotId, name: '退款城' }),
    );
    this.cityId = created.city.cityId;
    this.sessionId = created.sessionId;
    Object.assign(this.document, { level: 8, money: 100_000_000 });
    await this.report('open', {});
  }

  get money(): number {
    return this.document.money;
  }

  get verified(): VerifiedCityState {
    const { verifiedFiles } = this.server.database;
    return decodeVerifiedState(present(verifiedFiles.get(present(this.document.verified_file))));
  }

  /** 互不重叠、能放车站的平地。 */
  findStationSpots(count: number): (readonly [number, number])[] {
    const { slots, terrainFiles } = this.server.database;
    const fileId = present(slots.get(this.slotId)?.terrain_file_id);
    const view = decodeTerrainView(present(terrainFiles.get(fileId)));
    const spots: (readonly [number, number])[] = [];
    for (let i = 0; spots.length < count; i++) {
      const [x, y] = [10 + (i % 50) * 4, 10 + Math.floor(i / 50) * 4];
      const area = { anchorX: x, anchorY: y, width: 2, depth: 2 };
      if (validateFacilityTerrain(view, area, 'flat_land').ok) spots.push([x, y]);
    }
    return spots;
  }

  /** 上报一批改动，声称赚了很多钱；返回请求，方便原样重发。 */
  async report(batchId: string, changes: Partial<SyncChanges>): Promise<CitySyncRequest> {
    const request: CitySyncRequest = {
      action: 'city.sync',
      protocolVersion: PROTOCOL_VERSION,
      configVersion: CONFIG_VERSION,
      ...{ cityId: this.cityId, sessionId: this.sessionId, batchId, syncSeq: this.syncSeq },
      ...{ partIndex: 1, partCount: 1, clientSentAt: START_MS, creditsApplied: 1 },
      ...{ moneyDelta: 1_000_000_000, expenseReported: 0, xpDelta: 0 },
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      changes: { ...NO_CHANGES, ...changes },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    };
    await this.send(request);
    return request;
  }

  async send(request: CitySyncRequest): Promise<void> {
    this.syncSeq = citySyncResultSchema.parse(await this.call({ ...request })).syncSeq;
  }

  private get document() {
    return present(this.server.database.cities.get(this.cityId));
  }

  private async call(request: Readonly<Record<string, unknown>>): Promise<unknown> {
    const response = await this.server.call(
      { protocolVersion: PROTOCOL_VERSION, ...request },
      OPENID,
    );
    if (!response.ok) throw new Error(JSON.stringify(response));
    return response.data;
  }
}

async function openCity(): Promise<SyncingCity> {
  const city = new SyncingCity();
  await city.open();
  return city;
}

const makeStation = (
  id: number,
  [anchorX, anchorY]: readonly [number, number],
): SyncFacilityObject => ({
  ...{ id, kind: 'metro_station', subtype: 'metro_station', level: 1 },
  ...{ anchorX, anchorY, width: 2, depth: 2 },
  ...{ status: 'constructing', startedAt: START_MS, finishAt: START_MS + 600_000 },
});

const makeWork = (id: number, objectId: number): SyncConstruction => ({
  ...{ id, objectId, kind: 'build', fromLevel: 0, toLevel: 1, paid: 1_000_000_000 },
  ...{ startedAt: START_MS, finishAt: START_MS, undoUntil: START_MS + 10_000 },
});

const makeFreeBus = (id: number, number: number): SyncTransitLine => ({
  ...{ id, mode: 'bus', number, loop: false, stops: [257, 261], path: [], suspended: true },
  ...{ status: 'constructing', startedAt: START_MS, finishAt: START_MS + 5_000 },
});

describe('经过 city.sync 取消工程', () => {
  it('反复给车站换工程再取消，退回来的钱不超过付过的钱', async () => {
    const city = await openCity();
    const startMoney = city.money;
    const ids = Array.from({ length: STATION_COUNT }, (_, i) => 1_001 + i * 10);
    const spots = city.findStationSpots(STATION_COUNT);
    await city.report('build', {
      objectsUpsert: ids.map((id, i) => makeStation(id, present(spots[i]))),
      transitLinesUpsert: ids.map((id, i) => makeFreeBus(id + 2, i + 1)),
      constructionsUpsert: ids.flatMap((id) => [makeWork(id + 3, id), makeWork(id + 1, id + 2)]),
    });
    expect(city.verified.objects).toHaveLength(STATION_COUNT);
    expect(city.money).toBeLessThanOrEqual(startMoney - STATION_COUNT * STATION_COST);

    await city.report('swap', {
      ...cancel(...ids.map((id) => id + 1)),
      constructionsUpsert: ids.map((id) => makeWork(id + 4, id)),
    });
    await city.report('reuse', {
      ...cancel(...ids.map((id) => id + 3)),
      transitLinesUpsert: ids.map((id, i) => makeFreeBus(id, i + 10)),
    });
    await city.report('refund', cancel(...ids.map((id) => id + 4)));
    expect(city.money).toBeLessThanOrEqual(startMoney);
  });

  it('同一批重复提交，只退一次', async () => {
    const city = await openCity();
    const startMoney = city.money;
    const [spot] = city.findStationSpots(1);
    await city.report('build', {
      objectsUpsert: [makeStation(1_001, present(spot))],
      constructionsUpsert: [makeWork(1_002, 1_001)],
    });
    expect(city.money).toBeLessThanOrEqual(startMoney - STATION_COST);
    const request = await city.report('refund', cancel(1_002));
    expect(city.money).toBe(startMoney);
    await city.send(request);
    expect(city.money).toBe(startMoney);
    expect(city.verified.objects).toEqual([]);
  });
});
