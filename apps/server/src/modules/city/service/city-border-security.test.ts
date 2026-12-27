import {
  borderCheckEdgeResultSchema,
  cityCreateResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type BorderPortKind,
  type CitySyncRequest,
  type EdgeDirection,
  type GameResponse,
  type SyncChanges,
  type SyncConstruction,
  type SyncFacilityObject,
  type SyncRailSegment,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  decodeVerifiedState,
  encodeVerifiedState,
  getBorderInwardTileCoord,
  getBorderInwardTileIndex,
  getBorderTileCoord,
  getBorderTileIndex,
  validateFacilityTerrain,
  XP_LEVEL_MILESTONE_COUNT,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  buildConnectBorderChanges,
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { DAY_MS, makeOrderedPairId } from '../../shared';
import type { BorderPairDoc, BorderPortSideDoc } from '../repository/city-repository';
import { makeLineHeadMailId } from './city-border';
import { decodeTerrainView } from './terrain-cache';

const HOUR_MS = 3_600_000;

function mustGet<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) throw new Error(`missing ${label}`);
  return value;
}

function expectOkData(res: GameResponse): unknown {
  expect(res).toMatchObject({ ok: true });
  if (!res.ok) throw new Error(`unexpected error response: ${JSON.stringify(res)}`);
  return res.data;
}

function getImmediateOps(res: GameResponse): unknown[] {
  return (expectOkData(res) as { immediateOpResults: unknown[] }).immediateOpResults;
}

function sideOfSlot(
  ourSlotId: string,
  otherSlotId: string,
): { ours: 'a' | 'b'; theirs: 'a' | 'b' } {
  const ours: 'a' | 'b' = ourSlotId < otherSlotId ? 'a' : 'b';
  return { ours, theirs: ours === 'a' ? 'b' : 'a' };
}

function getPortSideDoc(
  server: MemoryServer,
  pairId: string,
  kind: BorderPortKind,
  side: 'a' | 'b',
): BorderPortSideDoc {
  const pair = mustGet(server.database.borderPairs.get(pairId), `pair:${pairId}`);
  const port = mustGet(pair.ports[kind], `port:${pairId}:${kind}`);
  return side === 'a' ? port.side_a : port.side_b;
}

function makeEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncRequest(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId: base.cityId,
    batchId: base.batchId,
    partIndex: 1,
    partCount: 1,
    sessionId: base.sessionId,
    syncSeq: base.syncSeq,
    configVersion: CONFIG_VERSION,
    clientSentAt: base.clientSentAt,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: makeEmptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

async function setupCity(server: MemoryServer, openid: string, name: string) {
  const enterData = expectOkData(
    await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const playerId = enterResultSchema.parse(enterData).playerId;
  expectOkData(
    await server.call(
      {
        action: 'privacy.agree',
        protocolVersion: PROTOCOL_VERSION,
        version: REQUIRED_PRIVACY_VERSION,
      },
      openid,
    ),
  );
  const previewData = expectOkData(
    await server.call({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, openid),
  );
  const slotId = slotPreviewResultSchema.parse(previewData).current.slotId;
  const createData = expectOkData(
    await server.call(
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
      openid,
    ),
  );
  const created = cityCreateResultSchema.parse(createData);
  return { playerId, slotId, cityId: created.city.cityId, sessionId: created.sessionId };
}

function advancePastProtection(
  server: MemoryServer,
  cityIds: readonly string[],
  nowMs: number,
  level = 7,
): number {
  const nextNow = nowMs + (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * DAY_MS;
  for (const id of cityIds) {
    const city = mustGet(server.database.cities.get(id), `city:${id}`);
    city.level = level;
    city.xp_level_at = Array.from({ length: XP_LEVEL_MILESTONE_COUNT }, (_, idx) => {
      if (idx === 0) return city.created_at;
      return idx < level ? nextNow - HOUR_MS : 0;
    });
    city.last_sync_at = nextNow - 60_000;
    city.money = 100_000_000;
  }
  return nextNow;
}

function readVerifiedState(server: MemoryServer, cityId: string) {
  const city = mustGet(server.database.cities.get(cityId), `city:${cityId}`);
  const bytes = mustGet(
    server.database.verifiedFiles.get(mustGet(city.verified_file, 'verified_file')),
    'verifiedBytes',
  );
  return decodeVerifiedState(bytes);
}

function findFlatSpot(server: MemoryServer, slotId: string, width: number, depth: number) {
  const slot = mustGet(server.database.slots.get(slotId), `slot:${slotId}`);
  const bytes = slot.terrain_file_id
    ? server.database.terrainFiles.get(slot.terrain_file_id)
    : undefined;
  if (!bytes) return { anchorX: 40, anchorY: 40 };
  const view = decodeTerrainView(bytes);
  for (let y = 12; y <= 200; y += 2) {
    for (let x = 12; x <= 200; x += 2) {
      if (validateFacilityTerrain(view, { anchorX: x, anchorY: y, width, depth }, 'flat_land').ok) {
        return { anchorX: x, anchorY: y };
      }
    }
  }
  throw new Error(`no flat spot on ${slotId}`);
}

function buildStandaloneBorderFreightRect(edge: EdgeDirection, cell: number) {
  const p0 = getBorderTileCoord(edge, cell);
  const p3 = getBorderInwardTileCoord(edge, cell, 3);
  const isHorizontal = edge === 'E' || edge === 'W';
  return {
    anchorX: Math.min(p0.x, p3.x),
    anchorY: Math.min(p0.y, p3.y),
    width: isHorizontal ? 4 : 2,
    depth: isHorizontal ? 2 : 4,
  };
}

describe('边界接口与期限调度安全回归测试（#35 PR 前安全审查 5 项漏洞修复）', () => {
  it('漏洞 1 [High]：同批 immediateOps 按 (pairId, kind) 严格去重并校验 constructionId 归属，彻底阻断向 cancelled_construction 注入任意工程 ID 骗全额退款', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-sec1-a', '安全甲');
    const b = await setupCity(server, 'openid-sec1-b', '安全乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 准备一座昂贵城内设施（警察局 id=9001, 工程 id=9101）以及一条合法边界高速（id=8002, 工程 id=8101）
    const plantSpot = findFlatSpot(server, a.slotId, 2, 2);
    const plantCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const plantObj: SyncFacilityObject = {
      id: 9001,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: plantSpot.anchorX,
      anchorY: plantSpot.anchorY,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.policeStation * 1_000,
    };
    const plantWork: SyncConstruction = {
      id: 9101,
      objectId: 9001,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: plantCost,
      startedAt: nowMs,
      finishAt: plantObj.finishAt,
      undoUntil: nowMs + 10_000,
    };
    const hwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 8000,
    });
    const hwWork: SyncConstruction = {
      id: 8101,
      objectId: 8002,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 105_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    const railChanges = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 8200,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    const railWork: SyncConstruction = {
      id: 8301,
      objectId: 8202,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 105_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    // 攻击 1A：同批对同一 (pairId, 'highway') 提交 2 条 build_border（第 2 条企图注入城内电厂工程 9101），
    // 同时同批另带一条不同 kind (pairId, 'rail') 的合法建口操作（须照常放行）
    const res1 = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'sec1-dup-batch',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [...hwChanges.roadsUpsert, ...railChanges.roadsUpsert],
            railsUpsert: [...railChanges.railsUpsert],
            objectsUpsert: [...hwChanges.objectsUpsert, ...railChanges.objectsUpsert, plantObj],
            constructionsUpsert: [hwWork, railWork, plantWork],
          }),
          immediateOps: [
            {
              opId: 'op-hw-first',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: hwBorder.cell,
              constructionId: 8101,
            },
            {
              opId: 'op-hw-dup-exploit',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: hwBorder.cell,
              constructionId: 9101,
              schemeCost: plantCost,
            },
            {
              opId: 'op-rail-distinct',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: railBorder.cell,
              constructionId: 8301,
            },
          ],
        },
      ),
      'openid-sec1-a',
    );
    expect(getImmediateOps(res1)).toEqual([
      { opId: 'op-hw-first', type: 'build_border', pairId, kind: 'highway', status: 'accepted' },
      {
        opId: 'op-hw-dup-exploit',
        type: 'build_border',
        pairId,
        kind: 'highway',
        status: 'rejected',
        reasonCode: 'ALREADY_EXISTS',
      },
      { opId: 'op-rail-distinct', type: 'build_border', pairId, kind: 'rail', status: 'accepted' },
    ]);
    // 绝不可向 cancelled_construction 写入电厂工程 9101
    expect(getPortSideDoc(server, pairId, 'highway', sides.ours).cancelled_construction).toBeNull();

    // 攻击 1B：单条 build_border 传入城内无关工程 ID 或 demolish 工程 ID -> 直接拒绝
    const c = await setupCity(server, 'openid-sec1-c', '安全丙');
    const d = await setupCity(server, 'openid-sec1-d', '安全丁');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdBorder = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);
    const cPlantSpot = findFlatSpot(server, c.slotId, 2, 2);
    const cPlant: SyncFacilityObject = {
      id: 9501,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: cPlantSpot.anchorX,
      anchorY: cPlantSpot.anchorY,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.policeStation * 1_000,
    };
    const cPlantWork: SyncConstruction = {
      id: 9601,
      objectId: 9501,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: plantCost,
      startedAt: nowMs,
      finishAt: cPlant.finishAt,
      undoUntil: nowMs + 10_000,
    };
    const cHwChanges = buildConnectedBorderChanges({
      edge: cdBorder.ourEdge,
      cell: cdBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 8500,
    });
    const cDemolishWork: SyncConstruction = {
      id: 8601,
      objectId: 8502,
      kind: 'demolish',
      fromLevel: 1,
      toLevel: 0,
      paid: 0,
      startedAt: nowMs,
      finishAt: nowMs,
      undoUntil: nowMs,
    };
    const resForeign = await server.call(
      makeSyncRequest(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'sec1-foreign-cid',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...cHwChanges,
            objectsUpsert: [...cHwChanges.objectsUpsert, cPlant],
            constructionsUpsert: [cPlantWork, cDemolishWork],
          }),
          immediateOps: [
            {
              opId: 'op-foreign-cid',
              type: 'build_border',
              pairId: cdPairId,
              kind: 'highway',
              cell: cdBorder.cell,
              constructionId: 9601,
            },
          ],
        },
      ),
      'openid-sec1-c',
    );
    expect(getImmediateOps(resForeign)[0]).toMatchObject({
      opId: 'op-foreign-cid',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(server.database.borderPairs.get(cdPairId)).toBeUndefined();

    const resDemolishCid = await server.call(
      makeSyncRequest(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'sec1-demolish-cid',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-demolish-cid',
              type: 'build_border',
              pairId: cdPairId,
              kind: 'highway',
              cell: cdBorder.cell,
              constructionId: 8601,
            },
          ],
        },
      ),
      'openid-sec1-c',
    );
    expect(getImmediateOps(resDemolishCid)[0]).toMatchObject({
      opId: 'op-demolish-cid',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });

    // 攻击 1C：后置取消防线（writeCancelledConstructionWithRetry）面对未归属工程 ID 绝不写入 cancelled_construction
    const cityC = mustGet(server.database.cities.get(c.cityId), 'cityC');
    const cityD = mustGet(server.database.cities.get(d.cityId), 'cityD');
    cityD.protected_until = nowMs + DAY_MS;
    cityC.last_batch_result = {
      syncSeq: cityC.sync_seq,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: null,
      postCommitDone: false,
      immediateOps: [
        {
          opId: 'op-poison-cancel',
          type: 'build_border',
          pairId: cdPairId,
          kind: 'highway',
          side: sideOfSlot(c.slotId, d.slotId).ours,
          cell: cdBorder.cell,
          constructionId: 9601,
          schemeCost: plantCost,
          status: 'accepted',
        },
      ],
    };
    const enterC = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-sec1-c',
    );
    expect(enterC.ok).toBe(true);
    const cdPairAfter = server.database.borderPairs.get(cdPairId);
    const cSideAfter = cdPairAfter?.ports.highway
      ? sideOfSlot(c.slotId, d.slotId).ours === 'a'
        ? cdPairAfter.ports.highway.side_a
        : cdPairAfter.ports.highway.side_b
      : undefined;
    expect(cSideAfter?.cancelled_construction ?? null).toBeNull();
  });

  it('漏洞 2 [High]：connect_border 强校验真实物理接入设施、resolvedHead === detectedHead 与解锁等级（含保护期提前接线）', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-sec2-a', '物理甲');
    const b = await setupCity(server, 'openid-sec2-b', '物理乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 修出高速与铁路线头到 B
    const hwBuild = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 6100,
    });
    const railBuild = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 6200,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec2-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwBuild.roadsUpsert, ...railBuild.roadsUpsert],
              railsUpsert: railBuild.railsUpsert,
              objectsUpsert: [...hwBuild.objectsUpsert, ...railBuild.objectsUpsert],
            }),
            immediateOps: [
              {
                opId: 'op-sec2-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
              {
                opId: 'op-sec2-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-sec2-a',
      ),
    );

    // 攻击 2A：B 边界格空无一物，试图零成本伪造 highway / ramp / rail 线头 -> 全部被拒
    const emptyFakeHw = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec2-b-empty-hw',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-empty-hw',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'highway',
            },
          ],
        },
      ),
      'openid-sec2-b',
    );
    expect(getImmediateOps(emptyFakeHw)[0]).toMatchObject({
      opId: 'op-empty-hw',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).head).toBe('none');
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');

    // 攻击 2B：B 在 Lv 1 时建造廉价 ramp，却谎报 head: 'highway'（既未达 Lv 7 又与物理 detectedHead='ramp' 不符）
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    cityB.level = 1;
    const rampChanges = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 6300,
      status: 'constructing',
    });
    const rampWork: SyncConstruction = {
      id: 6310,
      objectId: 6301,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
      startedAt: nowMs,
      finishAt: nowMs + BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000,
      undoUntil: nowMs + 10_000,
    };
    const lowLvlSpoof = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec2-b-lv1-spoof-hw',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ ...rampChanges, constructionsUpsert: [rampWork] }),
          immediateOps: [
            {
              opId: 'op-lv1-hw',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'highway',
              constructionId: 6310,
            },
          ],
        },
      ),
      'openid-sec2-b',
    );
    expect(getImmediateOps(lowLvlSpoof)[0]).toMatchObject({
      opId: 'op-lv1-hw',
      status: 'rejected',
      reasonCode: 'LEVEL_REQUIRED',
    });

    // 即便把 B 升到 Lv 7，仍禁止用物理 ramp 冒充 head: 'highway'
    cityB.level = 7;
    const rampAsHw = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec2-b-ramp-as-hw',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-ramp-as-hw',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'highway',
              constructionId: 6310,
            },
          ],
        },
      ),
      'openid-sec2-b',
    );
    expect(getImmediateOps(rampAsHw)[0]).toMatchObject({
      opId: 'op-ramp-as-hw',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });

    // 攻击 2C：保护期内（waitingReason === 'protection'）空地伪造或 Lv 2 接铁路均被拒
    cityB.protected_until = nowMs + 2 * DAY_MS;
    cityB.level = 2;
    cityB.running_port = null;
    const railSideB = getPortSideDoc(server, pairId, 'rail', sides.theirs);
    railSideB.state = 'waiting';
    railSideB.deadline = null;
    const protRailLv2 = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec2-b-prot-rail-lv2',
          syncSeq: 3,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-prot-rail-lv2',
              type: 'connect_border',
              pairId,
              kind: 'rail',
              head: 'freight_station',
            },
          ],
        },
      ),
      'openid-sec2-b',
    );
    expect(getImmediateOps(protRailLv2)[0]).toMatchObject({
      opId: 'op-prot-rail-lv2',
      status: 'rejected',
      reasonCode: 'LEVEL_REQUIRED',
    });
  });

  it('漏洞 3 [High]：connect_border 权威绑定真实边界工程、物理拆除立即解冻且 tick 完工复核闭环', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-sec3-a', '工期甲');
    const b = await setupCity(server, 'openid-sec3-b', '工期乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 建高速线头 -> B 开始 7 天期限，推进 2 天后剩 5 天
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec3-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: hwBorder.ourEdge,
                cell: hwBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 7000,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-sec3-a',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
            ],
          },
        ),
        'openid-sec3-a',
      ),
    );
    nowMs += 2 * DAY_MS;

    // B 建真实在建匝道（id=7101, 工程 id=7110, 工期 30s）+ 一座无关城内建筑工程（id=7210, 工期 600s）
    const rampDurationMs = BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000;
    const rampChanges = buildConnectBorderChanges({
      edge: hwBorder.neighborEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 7100,
      status: 'constructing',
    });
    const rampWork: SyncConstruction = {
      id: 7110,
      objectId: 7101,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
      startedAt: nowMs,
      finishAt: nowMs + rampDurationMs,
      undoUntil: nowMs + 10_000,
    };
    const unrelatedSpot = findFlatSpot(server, b.slotId, 2, 2);
    const unrelatedFinishAt = nowMs + BALANCE_CONFIG_V1.time.constructionSec.policeStation * 1_000;
    const unrelatedPlant: SyncFacilityObject = {
      id: 7201,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: unrelatedSpot.anchorX,
      anchorY: unrelatedSpot.anchorY,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: unrelatedFinishAt,
    };
    const unrelatedWork: SyncConstruction = {
      id: 7210,
      objectId: 7201,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost,
      startedAt: nowMs,
      finishAt: unrelatedFinishAt,
      undoUntil: nowMs + 10_000,
    };

    // 攻击 3A：B 企图将 connect_border 绑定到城内无关工程 7210 -> 直接拒绝
    const bindUnrelated = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec3-b-bind-unrelated',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...rampChanges,
            objectsUpsert: [...rampChanges.objectsUpsert, unrelatedPlant],
            constructionsUpsert: [rampWork, unrelatedWork],
          }),
          immediateOps: [
            {
              opId: 'op-bind-unrelated',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
              constructionId: 7210,
            },
          ],
        },
      ),
      'openid-sec3-b',
    );
    expect(getImmediateOps(bindUnrelated)[0]).toMatchObject({
      opId: 'op-bind-unrelated',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');

    // 攻击 3B：B 省略 constructionId 企图跳过工期瞬连 -> 服务端强制推导权威工程 7110 与其 finishAt 进入 frozen
    const omitCid = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec3-b-omit-cid',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-omit-cid',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
              schemeFinishAt: nowMs,
            },
          ],
        },
      ),
      'openid-sec3-b',
    );
    expect(getImmediateOps(omitCid)[0]).toMatchObject({
      opId: 'op-omit-cid',
      status: 'accepted',
      freezesDeadline: true,
    });
    const frozenSide = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(frozenSide.state).toBe('frozen');
    expect(frozenSide.connect_construction).toBe(7110);
    expect(frozenSide.connect_finish).toBe(nowMs + rampDurationMs);
    expect(frozenSide.remaining).toBe(5 * DAY_MS);

    // 攻击 3C：B 直接通过 objectsRemove 拆掉边界匝道 7101（不通过 constructionsCancel 也不发 cancel_stub）
    // -> classifyFrozenSide 必须立即检测到物理设施消失并解冻回 running（恢复 5 天剩余，而非白嫖 connected）
    nowMs += 5_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'sec3-b-remove-ramp',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [7101] }),
          },
        ),
        'openid-sec3-b',
      ),
    );
    const afterRemove = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterRemove.state).toBe('running');
    expect(afterRemove.head).toBe('none');
    expect(afterRemove.deadline).toBe(nowMs + 5 * DAY_MS);

    // 攻击 3D：completeFrozenPortInTick 终道防线 — 即便数据库残留 frozen 且已过 connect_finish，
    // 但已核数据无物理边界匝道，runTick 必须安全解冻而绝不授以 connected
    const pairDoc = mustGet(server.database.borderPairs.get(pairId), 'pairDoc');
    const sideDoc = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    sideDoc.state = 'frozen';
    sideDoc.head = 'ramp';
    sideDoc.connect_construction = 7210;
    sideDoc.connect_finish = nowMs - 1_000;
    sideDoc.freeze_until = nowMs + HOUR_MS;
    sideDoc.remaining = 4 * DAY_MS;
    pairDoc.next_due_at = nowMs - 1_000;
    await server.runTick();
    const afterTick = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterTick.state).toBe('running');
    expect(afterTick.head).toBe('none');
    expect(afterTick.deadline).toBe(nowMs + 4 * DAY_MS);
  });

  it('漏洞 4 [High]：裸 roadsRemove/railsRemove 拆边界干线触发 3 天冷却与邻居完整清理；tick 自愈毒化队列杜绝全服 DoS', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-sec4-a', '冷却甲');
    const b = await setupCity(server, 'openid-sec4-b', '冷却乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    const railBorder = findDryBuildableBorderCell(
      server,
      a.slotId,
      b.slotId,
      hwBorder.cell,
      'rail',
    );
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 修出已完工高速线头 + 铁路线头 -> B 高速 running，铁路 queued
    const hwBuild = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 7400,
    });
    const railBuild = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 7500,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec4-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwBuild.roadsUpsert, ...railBuild.roadsUpsert],
              railsUpsert: railBuild.railsUpsert,
              objectsUpsert: [...hwBuild.objectsUpsert, ...railBuild.objectsUpsert],
            }),
            immediateOps: [
              {
                opId: 'op-sec4-hw',
                type: 'build_border',
                pairId,
                kind: 'highway',
                cell: hwBorder.cell,
              },
              {
                opId: 'op-sec4-rail',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-sec4-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('queued');
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'highway',
      side: sides.theirs,
    });

    // 攻击 4A：A 不上报 demolish_border，直接通过 roadsRemove 拆掉边界高速 7402
    nowMs += 60_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec4-a-raw-roads-remove',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [7402] }),
          },
        ),
        'openid-sec4-a',
      ),
    );
    const aHwAfter = getPortSideDoc(server, pairId, 'highway', sides.ours);
    const bHwAfter = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    // 强制写入 3 天冷却
    expect(aHwAfter.head).toBe('none');
    expect(aHwAfter.cooldown_until).toBe(nowMs + 3 * DAY_MS);
    const checkCooldown = borderCheckEdgeResultSchema.parse(
      expectOkData(
        await server.call(
          {
            action: 'border.checkEdge',
            protocolVersion: PROTOCOL_VERSION,
            cityId: a.cityId,
            edge: hwBorder.ourEdge,
            kind: 'highway',
          },
          'openid-sec4-a',
        ),
      ),
    );
    expect(checkCooldown).toMatchObject({
      allowed: false,
      blockReason: 'COOLDOWN',
      cooldownDaysLeft: 3,
    });
    // 彻底清理邻居高速状态、线头信、补发 neighbor_removed 并顺延推进邻居排队铁路为 running
    expect(bHwAfter).toMatchObject({
      state: 'none',
      deadline: null,
      last_remaining: null,
      notified: 0,
      connect_construction: null,
      connect_finish: null,
    });
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway'))?.resolved_at,
    ).not.toBeNull();
    expect(
      [...server.database.mails.values()].some(
        (m) => m.city_id === b.cityId && m.kind === 'neighbor_removed',
      ),
    ).toBe(true);
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('running');
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'rail',
      side: sides.theirs,
    });

    // 攻击 4B：A 再直接通过 railsRemove 拆掉边界铁路 7502（不上报 demolish_border）
    nowMs += 60_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec4-a-raw-rails-remove',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ railsRemove: [7502] }),
          },
        ),
        'openid-sec4-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'rail', sides.ours).cooldown_until).toBe(
      nowMs + 3 * DAY_MS,
    );
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('none');
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
    expect(server.database.borderPairs.get(pairId)?.next_due_at ?? null).toBeNull();

    // 攻击 4C：向 border_pair 注入 55 条（超单次 50 上限）脏过期记录（对侧 head='none' 但本侧 state='running'）
    // 并在其后放一条真实到期接口 -> tick 必须自愈清理全部脏记录且绝不阻塞正常到期接口
    for (let i = 0; i < 55; i += 1) {
      const poisonId = `poison_slot_${String(i).padStart(3, '0')}_b`;
      const poisonPair: BorderPairDoc = {
        id: poisonId,
        slot_a: `poison_a_${String(i)}`,
        slot_b: b.slotId,
        city_a: a.cityId,
        city_b: b.cityId,
        version: 1,
        next_due_at: nowMs - 10 * DAY_MS + i * 1_000,
        ports: {
          highway: {
            cell: 100,
            ever_connected: false,
            side_a: { head: 'none', state: 'none', matched: false },
            side_b: {
              head: 'none',
              state: 'running',
              matched: false,
              deadline: nowMs - 10 * DAY_MS - HOUR_MS,
            },
          },
        },
      };
      server.database.borderPairs.set(poisonId, poisonPair);
    }
    const c = await setupCity(server, 'openid-sec4-c', '正常到期丙');
    const d = await setupCity(server, 'openid-sec4-d', '正常到期丁');
    const realPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdSides = sideOfSlot(c.slotId, d.slotId);
    const cdBorder = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'sec4-c-real',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: cdBorder.ourEdge,
                cell: cdBorder.cell,
                kind: 'highway',
                nowMs,
                idBase: 7600,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-sec4-c',
                type: 'build_border',
                pairId: realPairId,
                kind: 'highway',
                cell: cdBorder.cell,
              },
            ],
          },
        ),
        'openid-sec4-c',
      ),
    );
    const realDeadline = mustGet(
      getPortSideDoc(server, realPairId, 'highway', cdSides.theirs).deadline,
      'realDeadline',
    );
    nowMs = realDeadline + HOUR_MS + 1_000;

    // 跑两轮 tick：第一轮清理前 50 条脏记录，第二轮清理剩余 5 条并处理真实到期接口
    await server.runTick({ budgetMs: 10_000 });
    await server.runTick({ budgetMs: 10_000 });

    const remainingPoisonDue = [...server.database.borderPairs.values()].filter(
      (p) => p.id.startsWith('poison_slot_') && p.next_due_at != null,
    );
    expect(remainingPoisonDue).toHaveLength(0);
    // 真实到期城市 D 正常被处理进入 ending/history，未受脏记录 DoS 影响
    expect(server.database.cities.get(d.cityId)?.status).not.toBe('active');
    // B 城存活未被误杀
    expect(server.database.cities.get(b.cityId)?.status).toBe('active');
  });

  it('漏洞 5 [Medium]：贴边铁轨与独立边界货运站须通过完整前置校验，且步骤 7 被拒后绝不残留在 nextVerifiedState 中落盘', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-sec5-a', '铁禁甲');
    const b = await setupCity(server, 'openid-sec5-b', '铁禁乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const railBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'rail');

    // 清地形以便纯粹验证贴边铁轨/边界货运站核验
    mustGet(server.database.slots.get(a.slotId), 'slotA').terrain_file_id = null;
    mustGet(server.database.slots.get(b.slotId), 'slotB').terrain_file_id = null;

    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    const cityB = mustGet(server.database.cities.get(b.slotId ? b.cityId : b.cityId), 'cityB');
    cityA.level = 5;
    cityA.money = 100_000_000;
    cityB.level = 5;
    cityB.money = 100_000_000;

    // 攻击 5A：邻居 B 仍在保护期内，A 伪造 build_border(rail) 企图在边界格偷铺贴边铁轨
    const edgeRailTiles = [
      getBorderInwardTileIndex(railBorder.ourEdge, railBorder.cell, 2),
      getBorderInwardTileIndex(railBorder.ourEdge, railBorder.cell, 1),
      getBorderTileIndex(railBorder.ourEdge, railBorder.cell),
    ];
    const edgeRail: SyncRailSegment = {
      id: 8801,
      tiles: edgeRailTiles,
      length: edgeRailTiles.length,
    };
    const resProt = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'sec5-prot-rail',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ railsUpsert: [edgeRail] }),
          immediateOps: [
            {
              opId: 'op-sec5-prot',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: railBorder.cell,
            },
          ],
        },
      ),
      'openid-sec5-a',
    );
    expect(getImmediateOps(resProt)[0]).toMatchObject({
      opId: 'op-sec5-prot',
      status: 'rejected',
      reasonCode: 'NEIGHBOR_PROTECTED',
    });
    expect(readVerifiedState(server, a.cityId).rails).toHaveLength(0);

    // 攻击 5B：越过保护期、邻居 5×4 净空被设施占用，A 伪造 build_border(rail) -> 贴边铁轨绝不落盘
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 5);
    const blockerPt = getBorderInwardTileCoord(railBorder.neighborEdge, railBorder.cell, 1);
    const bBlocked = createEmptyVerifiedState(CONFIG_VERSION);
    bBlocked.syncSeq = 1;
    bBlocked.objects = [
      {
        id: 8899,
        kind: 'public_service',
        subtype: 'policeStation',
        level: 1,
        anchorX: blockerPt.x,
        anchorY: blockerPt.y,
        width: 2,
        depth: 2,
        status: 'active',
        startedAt: nowMs - 100_000,
        finishAt: nowMs - 50_000,
      },
    ];
    const bBlockedFile = `verified/${b.cityId}/1_sec5_block.ctvf.gz`;
    server.database.verifiedFiles.set(bBlockedFile, encodeVerifiedState(bBlocked));
    cityB.verified_file = bBlockedFile;
    cityB.sync_seq = 1;

    const resBlocked = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'sec5-clearance-blocked',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ railsUpsert: [edgeRail] }),
          immediateOps: [
            {
              opId: 'op-sec5-blocked',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: railBorder.cell,
            },
          ],
        },
      ),
      'openid-sec5-a',
    );
    expect(getImmediateOps(resBlocked)[0]).toMatchObject({
      opId: 'op-sec5-blocked',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(readVerifiedState(server, a.cityId).rails).toHaveLength(0);

    // 攻击 5C（步骤 4 与步骤 7 零缺口）：清空邻居障碍，使步骤 4 前置资格全部通过，
    // 但 A 城内无主路网导致步骤 7 判 NOT_CONNECTED_MAIN_NET -> 贴边铁轨绝不得残留在 nextVerifiedState 中
    const bClear = createEmptyVerifiedState(CONFIG_VERSION);
    bClear.syncSeq = 2;
    const bClearFile = `verified/${b.cityId}/2_sec5_clear.ctvf.gz`;
    server.database.verifiedFiles.set(bClearFile, encodeVerifiedState(bClear));
    cityB.verified_file = bClearFile;
    cityB.sync_seq = 2;

    const resDisconnected = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'sec5-step7-rejected-rail',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ railsUpsert: [edgeRail] }),
          immediateOps: [
            {
              opId: 'op-sec5-no-main',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: railBorder.cell,
            },
          ],
        },
      ),
      'openid-sec5-a',
    );
    expect(getImmediateOps(resDisconnected)[0]).toMatchObject({
      opId: 'op-sec5-no-main',
      status: 'rejected',
      reasonCode: 'NOT_CONNECTED_MAIN_NET',
    });
    expect(readVerifiedState(server, a.cityId).rails).toHaveLength(0);

    // 攻击 5D：独立边界货运站 — A 合法修出铁路线头，B 在 connect_border 被步骤 7 拒绝（如伪造 constructionId）时，
    // 边界独立货运站也不得残留在 B 的 nextVerifiedState.objects 中
    const validRailBuild = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 8900,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'sec5-a-valid-rail',
            syncSeq: 3,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(validRailBuild),
            immediateOps: [
              {
                opId: 'op-sec5-a-valid',
                type: 'build_border',
                pairId,
                kind: 'rail',
                cell: railBorder.cell,
              },
            ],
          },
        ),
        'openid-sec5-a',
      ),
    );
    const stationRect = buildStandaloneBorderFreightRect(railBorder.neighborEdge, railBorder.cell);
    const borderStation: SyncFacilityObject = {
      id: 8951,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      ...stationRect,
      status: 'constructing',
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
    };
    const resBadStationConn = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'sec5-b-bad-station-cid',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({ objectsUpsert: [borderStation] }),
          immediateOps: [
            {
              opId: 'op-sec5-b-bad-cid',
              type: 'connect_border',
              pairId,
              kind: 'rail',
              head: 'freight_station',
              constructionId: 999_999,
            },
          ],
        },
      ),
      'openid-sec5-b',
    );
    expect(getImmediateOps(resBadStationConn)[0]).toMatchObject({
      opId: 'op-sec5-b-bad-cid',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });
    expect(readVerifiedState(server, b.cityId).objects).toHaveLength(0);
  });
});

function getOptionalPortSideDoc(
  server: MemoryServer,
  pairId: string,
  kind: BorderPortKind,
  side: 'a' | 'b',
): BorderPortSideDoc | undefined {
  const port = server.database.borderPairs.get(pairId)?.ports[kind];
  if (!port) return undefined;
  return side === 'a' ? port.side_a : port.side_b;
}

function clearSlotTerrain(server: MemoryServer, slotIds: readonly string[]): void {
  for (const slotId of slotIds) {
    const slot = mustGet(server.database.slots.get(slotId), `slot:${slotId}`);
    slot.terrain_file_id = null;
    slot.edge_buildable = {
      N: [{ start: 4, end: 251 }],
      S: [{ start: 4, end: 251 }],
      W: [{ start: 4, end: 251 }],
      E: [{ start: 4, end: 251 }],
    };
  }
}

describe('边界接口安全复查 3 项 High 级漏洞回归测试（#35）', () => {
  it('复查漏洞 1 [High]：同批跨 kind 间距冲突在步骤 4/7 拦截并清贴边铁轨；严禁已完工或过撤销期旧工程写入 cancelled_construction', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-r1-a', '复查甲');
    const b = await setupCity(server, 'openid-r1-b', '复查乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const edgeInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    clearSlotTerrain(server, [a.slotId, b.slotId]);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 攻击 1A（先 highway 后 rail，间距仅 2 < 8）：步骤 4 与步骤 7 均拦截 rail，零 cancelled_construction 且零贴边铁轨残留
    const hwCell = 100;
    const closeRailCell = 102;
    const hwChanges = buildConnectedBorderChanges({
      edge: edgeInfo.ourEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 10_000,
    });
    const closeRailChanges = buildConnectedBorderChanges({
      edge: edgeInfo.ourEdge,
      cell: closeRailCell,
      kind: 'rail',
      nowMs,
      idBase: 10_100,
    });
    const hwWork: SyncConstruction = {
      id: 10_050,
      objectId: 10_002,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 105_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    const closeRailWork: SyncConstruction = {
      id: 10_150,
      objectId: 10_102,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 200_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    const resCloseRail = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'r1-close-hw-rail',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [...hwChanges.roadsUpsert, ...closeRailChanges.roadsUpsert],
            railsUpsert: closeRailChanges.railsUpsert,
            objectsUpsert: [...hwChanges.objectsUpsert, ...closeRailChanges.objectsUpsert],
            constructionsUpsert: [hwWork, closeRailWork],
          }),
          immediateOps: [
            {
              opId: 'op-r1-hw',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: hwCell,
              constructionId: 10_050,
            },
            {
              opId: 'op-r1-close-rail',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: closeRailCell,
              constructionId: 10_150,
              schemeCost: 200_000,
            },
          ],
        },
      ),
      'openid-r1-a',
    );
    expect(getImmediateOps(resCloseRail)).toEqual([
      { opId: 'op-r1-hw', type: 'build_border', pairId, kind: 'highway', status: 'accepted' },
      {
        opId: 'op-r1-close-rail',
        type: 'build_border',
        pairId,
        kind: 'rail',
        status: 'rejected',
        reasonCode: 'TOO_CLOSE',
      },
    ]);
    expect(server.database.borderPairs.get(pairId)?.ports.rail).toBeUndefined();
    expect(readVerifiedState(server, a.cityId).rails).toHaveLength(0);

    // 攻击 1B（反向：先 rail 后 highway，间距 3 < 8）：highway 直接判 rejected(TOO_CLOSE)，不进入步骤 13 取消退款
    const c = await setupCity(server, 'openid-r1-c', '复查丙');
    const d = await setupCity(server, 'openid-r1-d', '复查丁');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdEdge = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'rail');
    clearSlotTerrain(server, [c.slotId, d.slotId]);
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);

    const railFirst = buildConnectedBorderChanges({
      edge: cdEdge.ourEdge,
      cell: 120,
      kind: 'rail',
      nowMs,
      idBase: 10_200,
    });
    const hwSecond = buildConnectedBorderChanges({
      edge: cdEdge.ourEdge,
      cell: 123,
      kind: 'highway',
      nowMs,
      idBase: 10_300,
    });
    const hwSecondWork: SyncConstruction = {
      id: 10_350,
      objectId: 10_302,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 150_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    const resCloseHw = await server.call(
      makeSyncRequest(
        {
          cityId: c.cityId,
          sessionId: c.sessionId,
          batchId: 'r1-close-rail-hw',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [...railFirst.roadsUpsert, ...hwSecond.roadsUpsert],
            railsUpsert: railFirst.railsUpsert,
            objectsUpsert: [...railFirst.objectsUpsert, ...hwSecond.objectsUpsert],
            constructionsUpsert: [hwSecondWork],
          }),
          immediateOps: [
            {
              opId: 'op-r1-rail-1',
              type: 'build_border',
              pairId: cdPairId,
              kind: 'rail',
              cell: 120,
            },
            {
              opId: 'op-r1-hw-2',
              type: 'build_border',
              pairId: cdPairId,
              kind: 'highway',
              cell: 123,
              constructionId: 10_350,
              schemeCost: 150_000,
            },
          ],
        },
      ),
      'openid-r1-c',
    );
    expect(getImmediateOps(resCloseHw)).toEqual([
      {
        opId: 'op-r1-rail-1',
        type: 'build_border',
        pairId: cdPairId,
        kind: 'rail',
        status: 'accepted',
      },
      {
        opId: 'op-r1-hw-2',
        type: 'build_border',
        pairId: cdPairId,
        kind: 'highway',
        status: 'rejected',
        reasonCode: 'TOO_CLOSE',
      },
    ]);
    expect(server.database.borderPairs.get(cdPairId)?.ports.highway).toBeUndefined();

    // 攻击 1C & 1D：历史已完工工程禁止作为 constructionId；过撤销期未完工旧工程在步骤 13 失败时绝不写 cancelled_construction
    const e = await setupCity(server, 'openid-r1-e', '复查戊');
    const f = await setupCity(server, 'openid-r1-f', '复查己');
    const efPairId = makeOrderedPairId(e.slotId, f.slotId);
    const efSides = sideOfSlot(e.slotId, f.slotId);
    const efEdge = findDryBuildableBorderCell(server, e.slotId, f.slotId, undefined, 'highway');
    nowMs = advancePastProtection(server, [e.cityId, f.cityId], nowMs, 7);

    // syncSeq 0：先建边界高速与工程（不发 build_border）
    const oldHwChanges = buildConnectedBorderChanges({
      edge: efEdge.ourEdge,
      cell: efEdge.cell,
      kind: 'highway',
      nowMs,
      idBase: 10_400,
    });
    const oldHwWork: SyncConstruction = {
      id: 10_450,
      objectId: 10_402,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 105_000,
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
      undoUntil: nowMs + 10_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: e.cityId,
            sessionId: e.sessionId,
            batchId: 'r1-e-prebuild',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              ...oldHwChanges,
              constructionsUpsert: [oldHwWork],
            }),
          },
        ),
        'openid-r1-e',
      ),
    );

    // 推进 25 秒（已过 10s 撤销窗、尚未完工），尝试以旧工程洗白成 cancelled_construction
    nowMs += 25_000;
    const cityE = mustGet(server.database.cities.get(e.cityId), 'cityE');
    const cityF = mustGet(server.database.cities.get(f.cityId), 'cityF');
    cityF.protected_until = nowMs + DAY_MS;
    cityE.last_batch_result = {
      syncSeq: cityE.sync_seq,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: null,
      cityEndReason: null,
      postCommitDone: false,
      immediateOps: [
        {
          opId: 'op-r1-old-wash',
          type: 'build_border',
          pairId: efPairId,
          kind: 'highway',
          side: efSides.ours,
          cell: efEdge.cell,
          constructionId: 10_450,
          schemeCost: 105_000,
          status: 'accepted',
        },
      ],
    };
    expectOkData(
      await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, 'openid-r1-e'),
    );
    const eSideAfterOldWash = getOptionalPortSideDoc(server, efPairId, 'highway', efSides.ours);
    expect(eSideAfterOldWash?.cancelled_construction ?? null).toBeNull();
    const firstOldWashOp = cityE.last_batch_result.immediateOps[0];
    expect(firstOldWashOp).toMatchObject({
      opId: 'op-r1-old-wash',
      status: 'cancelled',
      reasonCode: 'NEIGHBOR_PROTECTED',
    });
    expect(firstOldWashOp?.cancelledRefund).toBeUndefined();

    // 推进到旧工程已完工（finishAt <= nowMs），解除保护期后携带已完工 constructionId 发 build_border 必须被拒
    nowMs += 200_000;
    cityF.protected_until = nowMs - 1_000;
    const eSessionAfterEnter = cityE.session_id;
    const resFinishedCid = await server.call(
      makeSyncRequest(
        {
          cityId: e.cityId,
          sessionId: eSessionAfterEnter,
          batchId: 'r1-e-finished-cid',
          syncSeq: cityE.sync_seq,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-r1-finished-cid',
              type: 'build_border',
              pairId: efPairId,
              kind: 'highway',
              cell: efEdge.cell,
              constructionId: 10_450,
            },
          ],
        },
      ),
      'openid-r1-e',
    );
    expect(getImmediateOps(resFinishedCid)[0]).toMatchObject({
      opId: 'op-r1-finished-cid',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });

    // 合法流程：不带已完工 constructionId 发 build_border 正常成功；F 对已完工匝道工程带 constructionId 发 connect_border 同样被拒
    const resValidBuild = await server.call(
      makeSyncRequest(
        {
          cityId: e.cityId,
          sessionId: eSessionAfterEnter,
          batchId: 'r1-e-valid-no-cid',
          syncSeq: cityE.sync_seq,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-r1-valid-no-cid',
              type: 'build_border',
              pairId: efPairId,
              kind: 'highway',
              cell: efEdge.cell,
            },
          ],
        },
      ),
      'openid-r1-e',
    );
    expect(getImmediateOps(resValidBuild)[0]).toMatchObject({
      opId: 'op-r1-valid-no-cid',
      status: 'accepted',
    });

    const fRampDurationMs = BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000;
    const fRampChanges = buildConnectBorderChanges({
      edge: efEdge.neighborEdge,
      cell: efEdge.cell,
      kind: 'highway',
      nowMs,
      idBase: 10_480,
      status: 'constructing',
    });
    const fRampWork: SyncConstruction = {
      id: 10_490,
      objectId: 10_481,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
      startedAt: nowMs,
      finishAt: nowMs + fRampDurationMs,
      undoUntil: nowMs + 10_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: f.cityId,
            sessionId: f.sessionId,
            batchId: 'r1-f-prebuild-ramp',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...fRampChanges, constructionsUpsert: [fRampWork] }),
          },
        ),
        'openid-r1-f',
      ),
    );
    nowMs += fRampDurationMs + 5_000;
    const resFinishedConnCid = await server.call(
      makeSyncRequest(
        {
          cityId: f.cityId,
          sessionId: f.sessionId,
          batchId: 'r1-f-finished-conn-cid',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-r1-f-finished-conn',
              type: 'connect_border',
              pairId: efPairId,
              kind: 'highway',
              head: 'ramp',
              constructionId: 10_490,
            },
          ],
        },
      ),
      'openid-r1-f',
    );
    expect(getImmediateOps(resFinishedConnCid)[0]).toMatchObject({
      opId: 'op-r1-f-finished-conn',
      status: 'rejected',
      reasonCode: 'CELL_UNBUILDABLE',
    });

    // B 批次 1 先建在建匝道，批次 2（过撤销期但未完工）再发 connect_border -> 正常冻结且权威绑定该工程
    const rampDurationMs = BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000;
    const bRampChanges = buildConnectBorderChanges({
      edge: edgeInfo.neighborEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 10_500,
      status: 'constructing',
    });
    const bRampWork: SyncConstruction = {
      id: 10_550,
      objectId: 10_501,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
      startedAt: nowMs,
      finishAt: nowMs + rampDurationMs,
      undoUntil: nowMs + 10_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r1-b-ramp-step1',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...bRampChanges, constructionsUpsert: [bRampWork] }),
          },
        ),
        'openid-r1-b',
      ),
    );
    nowMs += 15_000;
    const resBConnect = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'r1-b-ramp-step2',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-r1-b-conn',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
              constructionId: 10_550,
            },
          ],
        },
      ),
      'openid-r1-b',
    );
    expect(getImmediateOps(resBConnect)[0]).toMatchObject({
      opId: 'op-r1-b-conn',
      status: 'accepted',
      freezesDeadline: true,
    });
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      state: 'frozen',
      connect_construction: 10_550,
    });
  });

  it('复查漏洞 2 [High]：frozen 下发 demolish_border、G2d 拆除/裸删、以及省略 constructionsUpsert 冻结态三条路径均不可重置 7 天期限', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-r2-a', '期限甲');
    const b = await setupCity(server, 'openid-r2-b', '期限乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const edgeInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    clearSlotTerrain(server, [a.slotId, b.slotId]);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // A 建高速线头 -> B 开始 7 天倒计时
    const hwCell = 100;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'r2-a-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: edgeInfo.ourEdge,
                cell: hwCell,
                kind: 'highway',
                nowMs,
                idBase: 11_000,
              }),
            ),
            immediateOps: [
              { opId: 'op-r2-a', type: 'build_border', pairId, kind: 'highway', cell: hwCell },
            ],
          },
        ),
        'openid-r2-a',
      ),
    );

    // 推进 3 天（剩 4 天）
    nowMs += 3 * DAY_MS;
    const rampDurationMs = BALANCE_CONFIG_V1.time.constructionSec.ramp * 1_000;

    // 路径 A：正常进入 frozen（remaining = 4 天），然后发送 demolish_border -> 必须恢复 4 天剩期而非 7 天
    const rampA = buildConnectBorderChanges({
      edge: edgeInfo.neighborEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 11_100,
      status: 'constructing',
    });
    const rampAWork: SyncConstruction = {
      id: 11_150,
      objectId: 11_101,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
      startedAt: nowMs,
      finishAt: nowMs + rampDurationMs,
      undoUntil: nowMs + 10_000,
    };
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-freeze-a',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ ...rampA, constructionsUpsert: [rampAWork] }),
            immediateOps: [
              {
                opId: 'op-r2-freeze-a',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
                constructionId: 11_150,
              },
            ],
          },
        ),
        'openid-r2-b',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs)).toMatchObject({
      state: 'frozen',
      remaining: 4 * DAY_MS,
    });

    nowMs += 10_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-demolish-frozen',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [11_101], roadsRemove: [11_102] }),
            immediateOps: [
              { opId: 'op-r2-dem-frozen', type: 'demolish_border', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r2-b',
      ),
    );
    const afterPathA = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterPathA.state).toBe('running');
    expect(afterPathA.head).toBe('none');
    expect(afterPathA.deadline).toBe(nowMs + 4 * DAY_MS);

    // 路径 B（running 态 G2d 孤立设施）：再推进 2 天（仅剩 2 天），放孤立匝道后分别以 demolish_border 与裸 objectsRemove 拆除
    nowMs += 2 * DAY_MS;
    const expectedRunningDeadline = mustGet(afterPathA.deadline, 'afterPathA.deadline');
    const g2dRamp1 = buildConnectBorderChanges({
      edge: edgeInfo.neighborEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 11_200,
      connectedToMain: false,
      status: 'active',
    });
    const resG2d1 = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'r2-b-g2d-1',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(g2dRamp1),
          immediateOps: [
            { opId: 'op-r2-g2d-1', type: 'connect_border', pairId, kind: 'highway', head: 'ramp' },
          ],
        },
      ),
      'openid-r2-b',
    );
    expect(getImmediateOps(resG2d1)[0]).toMatchObject({
      opId: 'op-r2-g2d-1',
      status: 'accepted',
      freezesDeadline: false,
    });

    nowMs += HOUR_MS;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-g2d-demolish',
            syncSeq: 3,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [11_201] }),
            immediateOps: [
              { opId: 'op-r2-g2d-dem', type: 'demolish_border', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r2-b',
      ),
    );
    const afterG2dDemolish = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterG2dDemolish.state).toBe('running');
    expect(afterG2dDemolish.head).toBe('none');
    expect(afterG2dDemolish.deadline).toBe(expectedRunningDeadline);

    // 路径 B 续（裸 objectsRemove 移除 G2d 孤立设施）
    const g2dRamp2 = buildConnectBorderChanges({
      edge: edgeInfo.neighborEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 11_250,
      connectedToMain: false,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-g2d-2',
            syncSeq: 4,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(g2dRamp2),
            immediateOps: [
              {
                opId: 'op-r2-g2d-2',
                type: 'connect_border',
                pairId,
                kind: 'highway',
                head: 'ramp',
              },
            ],
          },
        ),
        'openid-r2-b',
      ),
    );
    nowMs += HOUR_MS;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-g2d-raw-remove',
            syncSeq: 5,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [11_251] }),
          },
        ),
        'openid-r2-b',
      ),
    );
    const afterG2dRawRemove = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterG2dRawRemove.state).toBe('running');
    expect(afterG2dRawRemove.head).toBe('none');
    expect(afterG2dRawRemove.deadline).toBe(expectedRunningDeadline);

    // 路径 C：省略 constructionsUpsert 使 connect_construction === null 的冻结态
    const remainingBeforeC = expectedRunningDeadline - nowMs;
    const rampNoWork = buildConnectBorderChanges({
      edge: edgeInfo.neighborEdge,
      cell: hwCell,
      kind: 'highway',
      nowMs,
      idBase: 11_300,
      status: 'constructing',
    });
    const resFreezeNoWork = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'r2-b-freeze-null-cid',
          syncSeq: 6,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(rampNoWork),
          immediateOps: [
            {
              opId: 'op-r2-freeze-null-cid',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
            },
          ],
        },
      ),
      'openid-r2-b',
    );
    expect(getImmediateOps(resFreezeNoWork)[0]).toMatchObject({
      opId: 'op-r2-freeze-null-cid',
      status: 'accepted',
      freezesDeadline: true,
    });
    const frozenNullCid = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(frozenNullCid.state).toBe('frozen');
    expect(frozenNullCid.connect_construction).toBeNull();
    expect(frozenNullCid.remaining).toBe(remainingBeforeC);

    // 路径 C1：重复发 connect_border 必须以 ALREADY_EXISTS 拒绝，绝不覆盖 remaining
    nowMs += 5_000;
    const resDupConnect = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'r2-b-dup-connect-null-cid',
          syncSeq: 7,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-r2-dup-null-cid',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              head: 'ramp',
            },
          ],
        },
      ),
      'openid-r2-b',
    );
    expect(getImmediateOps(resDupConnect)[0]).toMatchObject({
      opId: 'op-r2-dup-null-cid',
      status: 'rejected',
      reasonCode: 'ALREADY_EXISTS',
    });
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).remaining).toBe(
      remainingBeforeC,
    );

    // 路径 C2：connect_construction === null 的冻结态下发 cancel_stub / demolish_border 均严格恢复 remaining
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: b.cityId,
            sessionId: b.sessionId,
            batchId: 'r2-b-cancel-null-cid',
            syncSeq: 8,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [11_301], roadsRemove: [11_302] }),
            immediateOps: [
              { opId: 'op-r2-cancel-null-cid', type: 'cancel_stub', pairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r2-b',
      ),
    );
    const afterCancelNullCid = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(afterCancelNullCid.state).toBe('running');
    expect(afterCancelNullCid.head).toBe('none');
    expect(afterCancelNullCid.deadline).toBe(nowMs + remainingBeforeC);

    // 路径 B（waiting 态保护期 G2d 拆除）& 路径 C3（对侧 frozen 且 connect_construction === null 时发起方拆线头）
    const c = await setupCity(server, 'openid-r2-c', '期限丙');
    const d = await setupCity(server, 'openid-r2-d', '期限丁');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdSides = sideOfSlot(c.slotId, d.slotId);
    const cdEdge = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    clearSlotTerrain(server, [c.slotId, d.slotId]);
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'r2-c-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: cdEdge.ourEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 11_400,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r2-c',
                type: 'build_border',
                pairId: cdPairId,
                kind: 'highway',
                cell: 100,
              },
            ],
          },
        ),
        'openid-r2-c',
      ),
    );
    // 将 D 置回保护期 waiting 状态，验证 G2d 拆除不覆写 waiting 态与 since
    const cityD = mustGet(server.database.cities.get(d.cityId), 'cityD');
    cityD.protected_until = nowMs + 2 * DAY_MS;
    cityD.running_port = null;
    const dSide = getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs);
    dSide.state = 'waiting';
    dSide.deadline = null;
    const origWaitingSince = nowMs - HOUR_MS;
    dSide.since = origWaitingSince;

    const dG2d = buildConnectBorderChanges({
      edge: cdEdge.neighborEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 11_450,
      connectedToMain: false,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: d.cityId,
            sessionId: d.sessionId,
            batchId: 'r2-d-waiting-g2d',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(dG2d),
            immediateOps: [
              {
                opId: 'op-r2-d-wg2d',
                type: 'connect_border',
                pairId: cdPairId,
                kind: 'highway',
                head: 'ramp',
              },
            ],
          },
        ),
        'openid-r2-d',
      ),
    );
    nowMs += 30_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: d.cityId,
            sessionId: d.sessionId,
            batchId: 'r2-d-waiting-dem',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ objectsRemove: [11_451] }),
            immediateOps: [
              { opId: 'op-r2-d-wdem', type: 'demolish_border', pairId: cdPairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r2-d',
      ),
    );
    const dAfterWaitingDem = getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs);
    expect(dAfterWaitingDem.state).toBe('waiting');
    expect(dAfterWaitingDem.head).toBe('none');
    expect(dAfterWaitingDem.since).toBe(origWaitingSince);

    // 路径 C3：D 省略 constructionsUpsert 进入 frozen(connect_construction=null)，C 拆自己高速时须保留 D 冻结并设 ever_connected=true
    const dFreezeNull = buildConnectBorderChanges({
      edge: cdEdge.neighborEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 11_500,
      status: 'constructing',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: d.cityId,
            sessionId: d.sessionId,
            batchId: 'r2-d-freeze-null',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(dFreezeNull),
            immediateOps: [
              {
                opId: 'op-r2-d-fn',
                type: 'connect_border',
                pairId: cdPairId,
                kind: 'highway',
                head: 'ramp',
              },
            ],
          },
        ),
        'openid-r2-d',
      ),
    );
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'r2-c-dem-while-d-frozen',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [11_402] }),
            immediateOps: [
              { opId: 'op-r2-c-dem', type: 'demolish_border', pairId: cdPairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r2-c',
      ),
    );
    const cdPortAfter = mustGet(
      server.database.borderPairs.get(cdPairId)?.ports.highway,
      'cdPortAfter',
    );
    expect(cdPortAfter.ever_connected).toBe(true);
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs).state).toBe('frozen');
  });

  it('复查漏洞 3 [High]：裸拆干线留 ramp/rail_freight_station 强制按物理拆除记冷却并释放邻居；已接通降级按对侧形态诚实处理', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const a = await setupCity(server, 'openid-r3-a', '降级甲');
    const b = await setupCity(server, 'openid-r3-b', '降级乙');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const sides = sideOfSlot(a.slotId, b.slotId);
    const edgeInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId, undefined, 'highway');
    clearSlotTerrain(server, [a.slotId, b.slotId]);
    nowMs = advancePastProtection(server, [a.cityId, b.cityId], nowMs, 7);

    // 场景 3A-1 & 3B：A 修出未接高速(cell=100)与未接铁路(cell=120) -> B 高速 running、铁路 queued
    const hwChanges = buildConnectedBorderChanges({
      edge: edgeInfo.ourEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 12_000,
    });
    const railChanges = buildConnectedBorderChanges({
      edge: edgeInfo.ourEdge,
      cell: 120,
      kind: 'rail',
      nowMs,
      idBase: 12_100,
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'r3-a-build-both',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsUpsert: [...hwChanges.roadsUpsert, ...railChanges.roadsUpsert],
              railsUpsert: railChanges.railsUpsert,
              objectsUpsert: [...hwChanges.objectsUpsert, ...railChanges.objectsUpsert],
            }),
            immediateOps: [
              { opId: 'op-r3-hw', type: 'build_border', pairId, kind: 'highway', cell: 100 },
              { opId: 'op-r3-rail', type: 'build_border', pairId, kind: 'rail', cell: 120 },
            ],
          },
        ),
        'openid-r3-a',
      ),
    );
    expect(getPortSideDoc(server, pairId, 'highway', sides.theirs).state).toBe('running');
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('queued');

    // 攻击 3A-1：A 裸 roadsRemove 拆高速 12002，同时在边界格(100)放一座连主网 ramp -> 绝不可伪装维持 highway 或锁邻居！
    nowMs += 60_000;
    const connectedBorderRamp = buildConnectBorderChanges({
      edge: edgeInfo.ourEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 12_200,
      connectedToMain: true,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'r3-a-raw-hw-keep-connected-ramp',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsRemove: [12_002],
              roadsUpsert: connectedBorderRamp.roadsUpsert,
              objectsUpsert: connectedBorderRamp.objectsUpsert,
            }),
          },
        ),
        'openid-r3-a',
      ),
    );
    const aHwAfter = getPortSideDoc(server, pairId, 'highway', sides.ours);
    const bHwAfter = getPortSideDoc(server, pairId, 'highway', sides.theirs);
    expect(aHwAfter.head).toBe('none');
    expect(aHwAfter.cooldown_until).toBe(nowMs + 3 * DAY_MS);
    expect(bHwAfter.state).toBe('none');
    expect(bHwAfter.deadline).toBeNull();
    expect(
      server.database.mails.get(makeLineHeadMailId(pairId, sides.theirs, 'highway'))?.resolved_at,
    ).not.toBeNull();
    // 邻居排队铁路必须顺延推进为 running
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('running');
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'rail',
      side: sides.theirs,
    });

    // 攻击 3B：A 裸 railsRemove 拆铁路 12102，并在边界格(120)留一座贴边 rail_freight_station -> 强制物理拆除写冷却并释放 B
    nowMs += 60_000;
    const borderStationRect = buildStandaloneBorderFreightRect(edgeInfo.ourEdge, 120);
    const borderStationObj: SyncFacilityObject = {
      id: 12_250,
      kind: 'transport_facility',
      subtype: 'rail_freight_station',
      level: 1,
      ...borderStationRect,
      status: 'active',
      startedAt: nowMs - 40_000,
      finishAt: nowMs - 5_000,
    };
    const stationRoadTile1 = getBorderInwardTileIndex(edgeInfo.ourEdge, 122, 1);
    const stationRoadTile2 = getBorderInwardTileIndex(edgeInfo.ourEdge, 122, 2);
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'r3-a-raw-rail-keep-station',
            syncSeq: 2,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              railsRemove: [12_102],
              roadsUpsert: [
                {
                  id: 12_251,
                  grade: 'two_lane',
                  elevated: false,
                  tiles: [stationRoadTile1, stationRoadTile2],
                  length: 2,
                },
              ],
              objectsUpsert: [borderStationObj],
            }),
          },
        ),
        'openid-r3-a',
      ),
    );
    const aRailAfter = getPortSideDoc(server, pairId, 'rail', sides.ours);
    expect(aRailAfter.head).toBe('none');
    expect(aRailAfter.cooldown_until).toBe(nowMs + 3 * DAY_MS);
    expect(getPortSideDoc(server, pairId, 'rail', sides.theirs).state).toBe('none');
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();

    // 攻击 3A-2：未接发起高速裸拆时保留孤立未连网 ramp -> 绝不降级写 head='ramp'，必须强制物理拆除记 3 天冷却
    const c = await setupCity(server, 'openid-r3-c', '降级丙');
    const d = await setupCity(server, 'openid-r3-d', '降级丁');
    const cdPairId = makeOrderedPairId(c.slotId, d.slotId);
    const cdSides = sideOfSlot(c.slotId, d.slotId);
    const cdEdge = findDryBuildableBorderCell(server, c.slotId, d.slotId, undefined, 'highway');
    clearSlotTerrain(server, [c.slotId, d.slotId]);
    nowMs = advancePastProtection(server, [c.cityId, d.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'r3-c-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: cdEdge.ourEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 12_300,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r3-c',
                type: 'build_border',
                pairId: cdPairId,
                kind: 'highway',
                cell: 100,
              },
            ],
          },
        ),
        'openid-r3-c',
      ),
    );
    nowMs += 60_000;
    const isolatedBorderRamp = buildConnectBorderChanges({
      edge: cdEdge.ourEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 12_350,
      connectedToMain: false,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: c.cityId,
            sessionId: c.sessionId,
            batchId: 'r3-c-raw-hw-isolated-ramp',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsRemove: [12_302],
              objectsUpsert: isolatedBorderRamp.objectsUpsert,
            }),
          },
        ),
        'openid-r3-c',
      ),
    );
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.ours)).toMatchObject({
      head: 'none',
      cooldown_until: nowMs + 3 * DAY_MS,
    });
    expect(getPortSideDoc(server, cdPairId, 'highway', cdSides.theirs).state).toBe('none');
    expect(server.database.cities.get(d.cityId)?.running_port).toBeNull();

    // 场景 3C-1（对侧是 ramp，本侧 highway 降级为 ramp 不被支持 -> 强制按物理拆除处理并开启本侧 7 天期限）
    const e = await setupCity(server, 'openid-r3-e', '降级戊');
    const f = await setupCity(server, 'openid-r3-f', '降级己');
    const efPairId = makeOrderedPairId(e.slotId, f.slotId);
    const efSides = sideOfSlot(e.slotId, f.slotId);
    const efEdge = findDryBuildableBorderCell(server, e.slotId, f.slotId, undefined, 'highway');
    clearSlotTerrain(server, [e.slotId, f.slotId]);
    nowMs = advancePastProtection(server, [e.cityId, f.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: e.cityId,
            sessionId: e.sessionId,
            batchId: 'r3-e-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: efEdge.ourEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 12_400,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r3-e',
                type: 'build_border',
                pairId: efPairId,
                kind: 'highway',
                cell: 100,
              },
            ],
          },
        ),
        'openid-r3-e',
      ),
    );
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: f.cityId,
            sessionId: f.sessionId,
            batchId: 'r3-f-connect-ramp',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectBorderChanges({
                edge: efEdge.neighborEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 12_450,
                connectedToMain: true,
                status: 'active',
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r3-f-conn',
                type: 'connect_border',
                pairId: efPairId,
                kind: 'highway',
                head: 'ramp',
              },
            ],
          },
        ),
        'openid-r3-f',
      ),
    );
    nowMs += 60_000;
    const eRamp = buildConnectBorderChanges({
      edge: efEdge.ourEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 12_480,
      connectedToMain: true,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: e.cityId,
            sessionId: e.sessionId,
            batchId: 'r3-e-downgrade-vs-ramp',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsRemove: [12_402],
              roadsUpsert: eRamp.roadsUpsert,
              objectsUpsert: eRamp.objectsUpsert,
            }),
          },
        ),
        'openid-r3-e',
      ),
    );
    const eAfterVsRamp = getPortSideDoc(server, efPairId, 'highway', efSides.ours);
    expect(eAfterVsRamp.head).toBe('none');
    expect(eAfterVsRamp.matched).toBe(false);
    expect(eAfterVsRamp.state).toBe('running');
    expect(eAfterVsRamp.deadline).toBe(nowMs + 7 * DAY_MS);

    // 场景 3C-2（对侧是 highway，本侧 highway 降级为连主网 ramp -> 诚实更新 head='ramp' 而非维持虚假 'highway'）
    const g = await setupCity(server, 'openid-r3-g', '降级庚');
    const h = await setupCity(server, 'openid-r3-h', '降级辛');
    const ghPairId = makeOrderedPairId(g.slotId, h.slotId);
    const ghSides = sideOfSlot(g.slotId, h.slotId);
    const ghEdge = findDryBuildableBorderCell(server, g.slotId, h.slotId, undefined, 'highway');
    clearSlotTerrain(server, [g.slotId, h.slotId]);
    nowMs = advancePastProtection(server, [g.cityId, h.cityId], nowMs, 7);

    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: g.cityId,
            sessionId: g.sessionId,
            batchId: 'r3-g-build',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: ghEdge.ourEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 12_500,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r3-g',
                type: 'build_border',
                pairId: ghPairId,
                kind: 'highway',
                cell: 100,
              },
            ],
          },
        ),
        'openid-r3-g',
      ),
    );
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: h.cityId,
            sessionId: h.sessionId,
            batchId: 'r3-h-connect-hw',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges(
              buildConnectedBorderChanges({
                edge: ghEdge.neighborEdge,
                cell: 100,
                kind: 'highway',
                nowMs,
                idBase: 12_550,
              }),
            ),
            immediateOps: [
              {
                opId: 'op-r3-h-conn',
                type: 'connect_border',
                pairId: ghPairId,
                kind: 'highway',
                head: 'highway',
              },
            ],
          },
        ),
        'openid-r3-h',
      ),
    );
    nowMs += 60_000;
    const gRamp = buildConnectBorderChanges({
      edge: ghEdge.ourEdge,
      cell: 100,
      kind: 'highway',
      nowMs,
      idBase: 12_580,
      connectedToMain: true,
      status: 'active',
    });
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: g.cityId,
            sessionId: g.sessionId,
            batchId: 'r3-g-downgrade-vs-hw',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({
              roadsRemove: [12_502],
              roadsUpsert: gRamp.roadsUpsert,
              objectsUpsert: gRamp.objectsUpsert,
            }),
          },
        ),
        'openid-r3-g',
      ),
    );
    const gAfterVsHw = getPortSideDoc(server, ghPairId, 'highway', ghSides.ours);
    expect(gAfterVsHw.head).toBe('ramp');
    expect(gAfterVsHw.matched).toBe(true);

    // 之后 H 拆掉自己这头高速时，因 G 已诚实变为 'ramp'，H 若降级到 Lv 6 则因需 7 级高速接回而进入 waiting(level_7)
    const cityH = mustGet(server.database.cities.get(h.cityId), 'cityH');
    cityH.level = 6;
    cityH.xp_level_at = [
      cityH.created_at,
      nowMs - HOUR_MS,
      nowMs - HOUR_MS,
      nowMs - HOUR_MS,
      nowMs - HOUR_MS,
      nowMs - HOUR_MS,
      0,
      0,
      0,
      0,
    ];
    nowMs += 60_000;
    expectOkData(
      await server.call(
        makeSyncRequest(
          {
            cityId: h.cityId,
            sessionId: h.sessionId,
            batchId: 'r3-h-demolish-after-g-downgrade',
            syncSeq: 1,
            clientSentAt: nowMs,
          },
          {
            changes: makeEmptyChanges({ roadsRemove: [12_552] }),
            immediateOps: [
              { opId: 'op-r3-h-dem', type: 'demolish_border', pairId: ghPairId, kind: 'highway' },
            ],
          },
        ),
        'openid-r3-h',
      ),
    );
    const hAfterDem = getPortSideDoc(server, ghPairId, 'highway', ghSides.theirs);
    expect(hAfterDem.head).toBe('none');
    expect(hAfterDem.state).toBe('waiting');
  });
});
