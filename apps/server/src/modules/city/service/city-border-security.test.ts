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
