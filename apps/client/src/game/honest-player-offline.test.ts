/**
 * 诚实玩家随机操作加入离线段（含维护费、税收、人口经验、离线补算与会分片的大批次）：
 * 验证客户端与真实内存服务端两端净额逐分相等、经验一致。
 */

import { type CitySyncResult, PROTOCOL_VERSION, type SyncBuilding } from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import {
  BALANCE_CONFIG_V1,
  capDisplayXp,
  computeCreditXp,
  computeOfflinePopulationXp,
  CONFIG_VERSION,
  getCityAverageSatisfaction,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
} from '@city-link/sim';
import { decodeTerrain, type TerrainData } from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import { createGameClient } from '../net/game-client';
import { applyCreditsXpOnly } from './ad-effects';
import { createBuildController } from './build-controller';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';
import { SeededRandom } from './honest-player-operations';
import { makeHouse, type Point } from './honest-player-test-kit';
import { createOfflineCatchUpRunner } from './offline-catch-up-runner';
import { listConversionCancelInputs } from './step-sync-input';
import { createSyncController, type SyncController } from './sync-controller';

const START_MS = 1_700_000_000_000;

function createKv() {
  const map = new Map<string, string>();
  return {
    get: (k: string) => map.get(k) ?? null,
    set: (k: string, v: string) => {
      map.set(k, v);
    },
    remove: (k: string) => {
      map.delete(k);
    },
  };
}

function advanceOnlineFrames(
  session: CitySimSession,
  sync: SyncController,
  nowMs: number,
  frames = 2,
): void {
  for (let i = 0; i < frames; i += 1) {
    const step = session.stepFrame(nowMs);
    if (step.hourlyTaxDelta) sync.recordLocalTaxAccrual(step.hourlyTaxDelta);
    if (step.hourlyMaintenanceDelta) {
      sync.recordLocalMaintenanceAccrual(step.hourlyMaintenanceDelta);
    }
    if (step.hourlyXpDelta > 0) sync.recordLocalXpAccrual(step.hourlyXpDelta);
    for (const cancelInput of listConversionCancelInputs(step.events)) {
      sync.enqueueLocalChanges(cancelInput);
    }
    if (step.syncChanges) sync.enqueueLocalChanges({ changes: step.syncChanges });
  }
}

function drawRoadStroke(
  controller: ReturnType<typeof createBuildController>,
  from: Point,
  to: Point,
  nowMs: number,
): boolean {
  controller.selectTool('two_lane');
  controller.beginStroke(...from);
  controller.updateStroke(...to);
  controller.endStroke();
  const res = controller.confirmPreview(nowMs);
  if (!res.ok) controller.discardPreview();
  return res.ok;
}

function isFlatLandRect(
  terrain: TerrainData,
  rect: { readonly x: number; readonly y: number; readonly minW: number; readonly minH: number },
): boolean {
  const { surface, heights } = terrain;
  const { x, y, minW, minH } = rect;
  const v = SIM_MAP_SIZE + 1;
  const h0 = heights[y * v + x];
  for (let dy = 0; dy < minH; dy += 1) {
    for (let dx = 0; dx < minW; dx += 1) {
      if (surface[tileIndexOf(x + dx, y + dy, SIM_MAP_SIZE)] !== TERRAIN_SURFACE.LAND) return false;
      if (heights[(y + dy) * v + (x + dx)] !== h0) return false;
    }
  }
  return true;
}

function findFlatLandOrigin(terrain: TerrainData, minW: number, minH: number): Point {
  for (let y = 16; y < SIM_MAP_SIZE - minH - 16; y += 2) {
    for (let x = 16; x < SIM_MAP_SIZE - minW - 16; x += 2) {
      if (isFlatLandRect(terrain, { x, y, minW, minH })) return [x, y];
    }
  }
  return [40, 40];
}

function isInRoadBox(gx: number, gy: number, [baseX, baseY]: Point): boolean {
  return gx >= baseX - 2 && gx <= baseX + 18 && gy >= baseY - 2 && gy <= baseY + 18;
}

function appendHouseZonePatches(
  zonePatches: {
    start: number;
    count: number;
    zone: 'residential';
    densityCap: 'low';
  }[],
  gx: number,
  gy: number,
): void {
  for (let dy = 0; dy < 2; dy += 1) {
    zonePatches.push({
      start: tileIndexOf(gx, gy + dy, SIM_MAP_SIZE),
      count: 2,
      zone: 'residential',
      densityCap: 'low',
    });
  }
}

function enqueueSplitBatchBuildings(
  session: CitySimSession,
  sync: SyncController,
  terrain: TerrainData,
  origin: Point,
): void {
  const bulkBuildings: SyncBuilding[] = [];
  const zonePatches: { start: number; count: number; zone: 'residential'; densityCap: 'low' }[] =
    [];
  for (let gy = 20; gy < SIM_MAP_SIZE - 20 && bulkBuildings.length < 1_100; gy += 3) {
    for (let gx = 20; gx < SIM_MAP_SIZE - 20 && bulkBuildings.length < 1_100; gx += 3) {
      if (isInRoadBox(gx, gy, origin)) continue;
      if (!isFlatLandRect(terrain, { x: gx, y: gy, minW: 2, minH: 2 })) continue;
      const b = makeHouse(50_000 + bulkBuildings.length, [gx, gy]);
      upsertBuilding(session.getState(), b);
      bulkBuildings.push(b);
      appendHouseZonePatches(zonePatches, gx, gy);
    }
  }
  sync.enqueueLocalChanges({ changes: { zonePatches, buildingsUpsert: bulkBuildings } });
}

function runCatchUpAndQueue(
  session: CitySimSession,
  sync: SyncController,
  clockOrigin: number,
  nowMs: number,
): void {
  const departureSave = session.exportSave(sync.getStatus().syncSeq);
  const depSat = getCityAverageSatisfaction(session.getState(), BALANCE_CONFIG_V1);
  const depMoney = session.getState().money;
  const runner = createOfflineCatchUpRunner({
    session,
    clockOriginMs: clockOrigin,
    getServerNowMs: () => nowMs,
  });
  expect(runner.start(departureSave)).toBe(true);
  let outcome = null;
  for (let i = 0; i < 2_000 && !outcome; i += 1) {
    outcome = runner.stepFrame();
  }
  expect(outcome?.status).toBe('completed');
  const elapsedHours = outcome?.elapsedGameHours ?? 0;
  if (outcome?.syncChanges) sync.enqueueLocalChanges({ changes: outcome.syncChanges });
  const expectedPopXp = computeOfflinePopulationXp(
    { population: depSat.totalPopulation, satisfactionTier: depSat.tier, money: depMoney },
    elapsedHours,
    BALANCE_CONFIG_V1,
  );
  if (expectedPopXp > 0) sync.recordLocalXpAccrual(expectedPopXp);
  const capHours = session.getConfig().time.offlineCapGameHours;
  session.setOfflinePopXpHourCap(Math.max(0, capHours - elapsedHours));
}

function applyOfflineSyncToSession(params: {
  readonly cityId: string;
  readonly session: CitySimSession;
  readonly sync: SyncController;
  readonly appliedXpSeqs: Set<number>;
  readonly result: CitySyncResult;
  readonly newlyApplied: readonly {
    readonly id: string;
    readonly seq: number;
    readonly source: Parameters<typeof computeCreditXp>[0]['source'];
    readonly sourceId: string;
    readonly amount: number;
    readonly gameDate: number;
    readonly createdAt: number;
  }[];
}): void {
  const { cityId, session, sync, appliedXpSeqs, result, newlyApplied } = params;
  const st = session.getState();
  const snap = sync.getStatus();
  if (st.money !== snap.money) session.setMoney(snap.money);
  st.creditsApplied = Math.max(st.creditsApplied, snap.creditsApplied);
  if (result.offlineClaim && result.xpTotal !== undefined) {
    const nextXp =
      result.xp ?? capDisplayXp(result.xpTotal, result.level ?? st.level, BALANCE_CONFIG_V1);
    session.syncMeta({ xp: nextXp, xpTotal: result.xpTotal, nowMs: result.serverTime });
  }
  if (newlyApplied.length > 0) {
    applyCreditsXpOnly({
      credits: newlyApplied,
      cityId,
      session,
      syncController: sync,
      appliedXpSeqs,
      nowMs: result.serverTime,
    });
  }
}

async function bootstrapServerCity(seed: number, getNow: () => number) {
  const openid = `honest_off_${String(seed)}`;
  const server = createMemoryServer({ now: getNow, conflictRetryDelayMs: 1 });
  const client = createGameClient({ callGame: (req) => server.call(req, openid) });
  const enter = await client.enter(CONFIG_VERSION);
  if (enter.privacyVersion < enter.requiredPrivacyVersion) {
    await client.agreePrivacy(enter.requiredPrivacyVersion);
  }
  const preview = await client.previewSlot();
  const created = await client.createCity(preview.current.slotId, `离线城${String(seed)}`);
  const terrainBytes = await server.readTerrainFile(created.city.terrainFileId);
  if (!terrainBytes) throw new Error('missing terrain');
  return { client, created, terrain: decodeTerrain(terrainBytes) };
}

async function readServerCitySummary(client: ReturnType<typeof createGameClient>) {
  const reEnter = await client.enter(CONFIG_VERSION);
  const serverCity = reEnter.city;
  if (!serverCity) throw new Error('missing active city');
  const unappliedCreditsSum = serverCity.pendingCredits
    .filter((c) => c.seq > serverCity.creditsApplied)
    .reduce((s, c) => s + c.amount, 0);
  return {
    serverMoney: serverCity.money + unappliedCreditsSum,
    serverXpTotal: serverCity.xpTotal ?? serverCity.xp,
  };
}

async function runHonestOfflineSequence(seed: number, forceSplitBatch: boolean) {
  let nowMs = START_MS;
  const rng = new SeededRandom(seed);
  const { client, created, terrain } = await bootstrapServerCity(seed, () => nowMs);
  const { city } = created;

  const session = createCitySimSession({
    terrain,
    clockOriginMs: city.clockOrigin,
    level: city.level,
    money: city.money + city.pendingCredits.reduce((s, c) => s + c.amount, 0),
  });
  const appliedXpSeqs = new Set<number>(city.pendingCredits.map((c) => c.seq));
  let sawOfflineClaim = false;
  let partCountMax = 1;

  const sync = createSyncController({
    cityId: city.cityId,
    sessionId: created.sessionId,
    syncSeq: city.syncSeq,
    money: session.getState().money,
    creditsApplied: city.pendingCredits.reduce((m, c) => Math.max(m, c.seq), city.creditsApplied),
    initialOffline: true,
    kvStorage: createKv(),
    client,
    now: () => nowMs,
    onSyncResult: (result, batch, newlyApplied) => {
      partCountMax = Math.max(partCountMax, batch.partCount);
      if (result.offlineClaim) {
        sawOfflineClaim = true;
        session.setOfflinePopXpHourCap(null);
      }
      applyOfflineSyncToSession({
        cityId: city.cityId,
        session,
        sync,
        appliedXpSeqs,
        result,
        newlyApplied,
      });
    },
  });
  const build = createBuildController({ session, syncController: sync, nowMs: () => nowMs });

  const origin = findFlatLandOrigin(terrain, 16, 16);
  for (let i = 0; i < 3; i += 1) {
    const y = origin[1] + 1 + i * 4;
    drawRoadStroke(build, [origin[0] + 1, y], [origin[0] + 8 + rng.below(5), y], nowMs);
  }
  nowMs += 3 * 60_000;
  advanceOnlineFrames(session, sync, nowMs);
  await sync.syncNow();

  nowMs += (15 + rng.below(700)) * 60_000;
  runCatchUpAndQueue(session, sync, city.clockOrigin, nowMs);
  nowMs += 2 * 60_000;
  drawRoadStroke(
    build,
    [origin[0] + 1, origin[1] + 13],
    [origin[0] + 7 + rng.below(4), origin[1] + 13],
    nowMs,
  );
  advanceOnlineFrames(session, sync, nowMs);
  if (forceSplitBatch) enqueueSplitBatchBuildings(session, sync, terrain, origin);

  await sync.syncNow(undefined, { gatherForOfflineGap: true });
  nowMs += 60_000;
  advanceOnlineFrames(session, sync, nowMs);
  await sync.syncNow();

  const serverSummary = await readServerCitySummary(client);
  expect(
    computeCreditXp({ source: 'offline', amount: 100_000 }, 1, BALANCE_CONFIG_V1),
  ).toBeGreaterThan(0);
  sync.dispose();

  return {
    clientMoney: sync.getStatus().money,
    ...serverSummary,
    clientXpTotal: session.getState().xpTotal,
    sawOfflineClaim,
    partCountMax,
  };
}

describe('诚实玩家随机序列加入离线段（两端核对）', () => {
  it.each([1, 2, 3, 4])(
    '种子 %i：在线 + 离线段 + 没网游玩 + 重连后两端净额逐分相等且经验一致',
    async (seed) => {
      const res = await runHonestOfflineSequence(seed, false);
      expect(res.sawOfflineClaim).toBe(true);
      expect(res.clientMoney).toBe(res.serverMoney);
      expect(res.clientXpTotal).toBe(res.serverXpTotal);
      expect(PROTOCOL_VERSION).toBe(17);
    },
    30_000,
  );

  it('会分片的大批次离线段：维护费与税归尾、分片盖章后两端净额逐分相等且经验一致', async () => {
    const res = await runHonestOfflineSequence(99, true);
    expect(res.sawOfflineClaim).toBe(true);
    expect(res.partCountMax).toBeGreaterThan(1);
    expect(res.clientMoney).toBe(res.serverMoney);
    expect(res.clientXpTotal).toBe(res.serverXpTotal);
  }, 30_000);

  it('回归 #38 C5/C15：离线满 480 小时后再断网游玩数小时并重连，不重复发税经验且两端净额与经验一致', async () => {
    let nowMs = START_MS;
    const { client, created, terrain } = await bootstrapServerCity(480, () => nowMs);
    const { city } = created;
    const session = createCitySimSession({
      terrain,
      clockOriginMs: city.clockOrigin,
      level: city.level,
      money: city.money + city.pendingCredits.reduce((s, c) => s + c.amount, 0),
    });
    const appliedXpSeqs = new Set<number>(city.pendingCredits.map((c) => c.seq));
    let sawOfflineClaim = false;
    const sync = createSyncController({
      cityId: city.cityId,
      sessionId: created.sessionId,
      syncSeq: city.syncSeq,
      money: session.getState().money,
      creditsApplied: city.pendingCredits.reduce((m, c) => Math.max(m, c.seq), city.creditsApplied),
      initialOffline: true,
      kvStorage: createKv(),
      client,
      now: () => nowMs,
      onSyncResult: (result, _batch, newlyApplied) => {
        if (result.offlineClaim) {
          sawOfflineClaim = true;
          session.setOfflinePopXpHourCap(null);
        }
        applyOfflineSyncToSession({
          cityId: city.cityId,
          session,
          sync,
          appliedXpSeqs,
          result,
          newlyApplied,
        });
      },
    });
    const build = createBuildController({ session, syncController: sync, nowMs: () => nowMs });
    const origin = findFlatLandOrigin(terrain, 16, 16);
    drawRoadStroke(build, [origin[0] + 1, origin[1] + 1], [origin[0] + 10, origin[1] + 1], nowMs);
    const house = makeHouse(80_001, [origin[0] + 1, origin[1] + 2]);
    upsertBuilding(session.getState(), house);
    sync.enqueueLocalChanges({
      changes: {
        zonePatches: [
          {
            start: tileIndexOf(origin[0] + 1, origin[1] + 2, SIM_MAP_SIZE),
            count: 2,
            zone: 'residential',
            densityCap: 'low',
          },
          {
            start: tileIndexOf(origin[0] + 1, origin[1] + 3, SIM_MAP_SIZE),
            count: 2,
            zone: 'residential',
            densityCap: 'low',
          },
        ],
        buildingsUpsert: [house],
      },
    });
    nowMs += 3 * 60_000;
    advanceOnlineFrames(session, sync, nowMs);
    await sync.syncNow();

    // 离线 500 小时（超 480 上限），补算完剩余人口经验额度为 0，再断网玩 2 游戏小时
    nowMs += 500 * 60_000;
    runCatchUpAndQueue(session, sync, city.clockOrigin, nowMs);
    nowMs += 2 * 60_000;
    advanceOnlineFrames(session, sync, nowMs, 6);

    await sync.syncNow(undefined, { gatherForOfflineGap: true });
    nowMs += 60_000;
    advanceOnlineFrames(session, sync, nowMs, 4);
    await sync.syncNow();

    const serverSummary = await readServerCitySummary(client);
    expect(sawOfflineClaim).toBe(true);
    expect(sync.getStatus().money).toBe(serverSummary.serverMoney);
    expect(session.getState().xpTotal).toBe(serverSummary.serverXpTotal);
    sync.dispose();
  }, 30_000);
});
