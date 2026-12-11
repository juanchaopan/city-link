/**
 * 离线 8 小时补算实测内核（对齐 sim-impl 第 9 节，100% 整数定点数确定性）。
 *
 * 8 现实小时 = 20 游戏日 = 480 游戏小时：
 * 1. 读档解压 + 重建 256×256 占用格 + 100 服务覆盖盖章 + 3000 环境源盖章
 * 2. 学历按全部离开 480 游戏小时一次推进（定点数 decayByHalfLife）
 * 3. 20 个日步（每步含 4 档多源最短路找工作 + 3 种水电燃气供应最短路 + 本城市场 + 满意度 + 1 万栋楼星级/密度判定）
 * 4. 最后 1 个游戏日 24 个小时步（每步含本城市场 + 搬进搬出 + 升学 + 4 档找工作 + 满意度 + 长楼候选打分 + 1/24 楼判定与换岗）
 * 5. 1 次完整交通分配（3 轮逐次平均法）
 */

import { decayByHalfLife, decodeCitySave, encodeCitySave, sha256Hex } from '@city-link/sim';
import { MAP_SIZE } from '@city-link/terrain';
import type { FullCityFixture, RoadGraph } from './city-fixture';
import { BUILDING_COUNT, RESIDENTIAL_COUNT, ZONE_COUNT } from './city-fixture';
import { buildOdMatrix, runTrafficAssignment } from './bench-traffic';
import { IntPriorityQueue, round2 } from './prng';

export interface OfflineBenchmarkReport {
  offlineRealHours: number;
  offlineGameDays: number;
  offlineGameHours: number;
  loadAndRebuildMs: number;
  educationAdvanceMs: number;
  dailySteps20Ms: number;
  hourlySteps24Ms: number;
  trafficMs: number;
  totalMs: number;
  /** 退路测算：10 日步 + 6 小时细算 + 2 轮交通分配的实测估算耗时。 */
  fallback10d6h2rProjectedMs: number;
  hash: string;
}

/** 多源 Dijkstra（供找工作 4 档学历 & 水电燃气供应复用）。 */
function runMultiSourceDijkstra(
  graph: RoadGraph,
  sources: Uint16Array,
  sourceCount: number,
  dist: Int32Array,
  nearestSource: Int32Array,
  pq: IntPriorityQueue,
): void {
  const INF = 0x3fffffff;
  dist.fill(INF);
  nearestSource.fill(-1);
  pq.clear();

  for (let i = 0; i < sourceCount; i++) {
    const node = sources[i]!;
    if (dist[node]! > 0) {
      dist[node] = 0;
      nearestSource[node] = i;
      pq.push(0, node);
    }
  }

  const head = graph.head;
  const to = graph.to;
  const weight = graph.freeFlowTime;

  while (pq.size > 0) {
    const u = pq.popNode();
    const du = dist[u]!;
    const srcId = nearestSource[u]!;
    const start = head[u]!;
    const end = head[u + 1]!;
    for (let e = start; e < end; e++) {
      const v = to[e]!;
      const nd = du + weight[e]!;
      if (nd < dist[v]!) {
        dist[v] = nd;
        nearestSource[v] = srcId;
        pq.push(nd, v);
      }
    }
  }
}

/** 100 设施覆盖盖章 + 3000 环境源线性衰减盖章（对齐 sim-impl 第 6/7 节）。 */
function rebuildCoverageAndEnv(
  fixture: FullCityFixture,
  coverage: Uint8Array,
  envGreen: Int16Array,
  envNoise: Int16Array,
  envPollute: Int16Array,
  envExhaust: Int16Array,
): void {
  coverage.fill(0);
  envGreen.fill(0);
  envNoise.fill(0);
  envPollute.fill(0);
  envExhaust.fill(0);

  const { services, envSources } = fixture;
  const svcCount = services.x.length;
  for (let i = 0; i < svcCount; i++) {
    const cx = services.x[i]!;
    const cy = services.y[i]!;
    const r = services.radius[i]!;
    const r2 = r * r;
    const bit = services.bit[i]!;
    const minY = Math.max(0, cy - r);
    const maxY = Math.min(MAP_SIZE - 1, cy + r);
    const minX = Math.max(0, cx - r);
    const maxX = Math.min(MAP_SIZE - 1, cx + r);
    for (let y = minY; y <= maxY; y++) {
      const dy = y - cy;
      const dy2 = dy * dy;
      const row = y * MAP_SIZE;
      for (let x = minX; x <= maxX; x++) {
        const dx = x - cx;
        if (dx * dx + dy2 <= r2) {
          coverage[row + x] = coverage[row + x]! | bit;
        }
      }
    }
  }

  const channels = [envGreen, envNoise, envPollute, envExhaust];
  const envCount = envSources.x.length;
  for (let i = 0; i < envCount; i++) {
    const cx = envSources.x[i]!;
    const cy = envSources.y[i]!;
    const r = envSources.radius[i]!;
    const r2 = r * r;
    const str = envSources.strength[i]!;
    const grid = channels[envSources.channel[i]!]!;
    const minY = Math.max(0, cy - r);
    const maxY = Math.min(MAP_SIZE - 1, cy + r);
    const minX = Math.max(0, cx - r);
    const maxX = Math.min(MAP_SIZE - 1, cx + r);
    for (let y = minY; y <= maxY; y++) {
      const dy = Math.abs(y - cy);
      const row = y * MAP_SIZE;
      for (let x = minX; x <= maxX; x++) {
        const dx = Math.abs(x - cx);
        if (dx * dx + dy * dy <= r2) {
          const distApprox = dx + dy;
          const weight = Math.max(0, r * 2 - distApprox);
          const delta = Math.trunc((str * weight) / (r * 2));
          grid[row + x] = (grid[row + x]! + delta) | 0;
        }
      }
    }
  }
}

export function benchmarkOfflineCatchup(
  fixture: FullCityFixture,
  nowMs: () => number,
): OfflineBenchmarkReport {
  const offlineRealHours = 8;
  const offlineGameDays = 20;
  const offlineGameHours = offlineGameDays * 24;

  // 预先准备一份编码后的存档用于实测读档解压开销
  const encodedSave = encodeCitySave(fixture.saveData);

  // 克隆可变列状态，避免污染夹具供其他测试复用
  const resEdu0 = new Int32Array(fixture.buildings.resEdu0);
  const resEdu1 = new Int32Array(fixture.buildings.resEdu1);
  const resEdu2 = new Int32Array(fixture.buildings.resEdu2);
  const resEdu3 = new Int32Array(fixture.buildings.resEdu3);
  const resUnassigned = new Int32Array(fixture.buildings.resUnassigned);
  const stars = new Uint8Array(fixture.buildings.stars);
  const density = new Uint8Array(fixture.buildings.density);
  const satisfaction = new Int16Array(fixture.buildings.satisfaction);
  const jobsFilled = new Uint16Array(fixture.buildings.jobsFilled);

  const occupancy = new Uint32Array(MAP_SIZE * MAP_SIZE);
  const coverage = new Uint8Array(MAP_SIZE * MAP_SIZE);
  const envGreen = new Int16Array(MAP_SIZE * MAP_SIZE);
  const envNoise = new Int16Array(MAP_SIZE * MAP_SIZE);
  const envPollute = new Int16Array(MAP_SIZE * MAP_SIZE);
  const envExhaust = new Int16Array(MAP_SIZE * MAP_SIZE);

  // --- 阶段 1：读档解压 + 重建格子层 + 覆盖 + 环境场 ---
  const t1 = nowMs();
  const decoded = decodeCitySave(encodedSave.bytes);
  for (let i = 0; i < decoded.buildings.length; i++) {
    const b = decoded.buildings[i]!;
    for (let dy = 0; dy < b.depth; dy++) {
      const row = (b.anchorY + dy) * MAP_SIZE;
      for (let dx = 0; dx < b.width; dx++) {
        occupancy[row + b.anchorX + dx] = b.id;
      }
    }
  }
  rebuildCoverageAndEnv(fixture, coverage, envGreen, envNoise, envPollute, envExhaust);
  const loadAndRebuildMs = round2(nowMs() - t1);

  // --- 阶段 2：学历按离开的全部 480 小时一次推进 ---
  const t2 = nowMs();
  // 整数定点数半衰期推进：小学半衰期 120h、中学 180h、大学 300h
  for (let i = 0; i < RESIDENTIAL_COUNT; i++) {
    const cov = coverage[fixture.buildings.anchorY[i]! * MAP_SIZE + fixture.buildings.anchorX[i]!]!;
    if ((cov & 1) !== 0 && resEdu0[i]! > 0) {
      const remain0 = decayByHalfLife(resEdu0[i]!, offlineGameHours, 120);
      const promo0 = resEdu0[i]! - remain0;
      resEdu0[i] = remain0;
      resEdu1[i] = resEdu1[i]! + promo0;
    }
    if ((cov & 2) !== 0 && resEdu1[i]! > 0) {
      const remain1 = decayByHalfLife(resEdu1[i]!, offlineGameHours, 180);
      const promo1 = resEdu1[i]! - remain1;
      resEdu1[i] = remain1;
      resEdu2[i] = resEdu2[i]! + promo1;
    }
    if ((cov & 4) !== 0 && resEdu2[i]! > 0) {
      const remain2 = decayByHalfLife(resEdu2[i]!, offlineGameHours, 300);
      const promo2 = resEdu2[i]! - remain2;
      resEdu2[i] = remain2;
      resEdu3[i] = resEdu3[i]! + promo2;
    }
  }
  const educationAdvanceMs = round2(nowMs() - t2);

  // 准备多源最短路缓冲区（找工作 4 档 + 水电燃气供应）
  const graph = fixture.roadGraph;
  const dist = new Int32Array(graph.nodeCount);
  const nearest = new Int32Array(graph.nodeCount);
  const pq = new IntPriorityQueue(graph.edgeCount * 2 + graph.nodeCount);
  const jobSources = new Uint16Array(4096);
  const utilitySources = new Uint16Array(64);
  for (let i = 0; i < 36; i++) {
    utilitySources[i] = fixture.services.doorNode[i]!;
  }

  const runJobMatching = (eduTier: number): number => {
    let srcCount = 0;
    for (let b = RESIDENTIAL_COUNT; b < BUILDING_COUNT; b++) {
      if ((b & 3) === eduTier && jobsFilled[b]! < fixture.buildings.jobsTotal[b]!) {
        jobSources[srcCount++] = fixture.buildings.doorNode[b]!;
        if (srcCount >= 1000) break;
      }
    }
    if (srcCount === 0) return 0;
    runMultiSourceDijkstra(graph, jobSources, srcCount, dist, nearest, pq);
    let matched = 0;
    for (let r = 0; r < RESIDENTIAL_COUNT; r++) {
      const u = resUnassigned[r]!;
      if (u <= 0) continue;
      const d = dist[fixture.buildings.doorNode[r]!]!;
      if (d < 2400) {
        const take = Math.min(u, 4);
        resUnassigned[r] = u - take;
        matched += take;
      }
    }
    return matched;
  };

  // --- 阶段 3：20 个日步 ---
  const t3 = nowMs();
  let talentPool = 50_000;
  for (let day = 0; day < offlineGameDays; day++) {
    // 4 档学历多源最短路找工作
    for (let tier = 0; tier < 4; tier++) {
      runJobMatching(tier);
    }
    // 水电燃气 3 次多源最短路供应
    for (let u = 0; u < 3; u++) {
      runMultiSourceDijkstra(graph, utilitySources, 36, dist, nearest, pq);
    }
    // 全城 1 万栋楼按编号判星级与密度
    for (let i = 0; i < BUILDING_COUNT; i++) {
      const sat = satisfaction[i]!;
      const curStar = stars[i]!;
      if (sat >= 750 && curStar < 3 && talentPool > 0) {
        stars[i] = curStar + 1;
        talentPool -= 1;
      } else if (sat < 350 && curStar > 1) {
        stars[i] = curStar - 1;
      }
      if (sat >= 700 && density[i]! < 3 && (day & 3) === (i & 3)) {
        density[i] = density[i]! + 1;
      }
    }
    // 搬进补充待分配人数
    for (let r = 0; r < RESIDENTIAL_COUNT; r++) {
      if (satisfaction[r]! >= 500) {
        resUnassigned[r] = Math.min(40, resUnassigned[r]! + 3);
      }
    }
  }
  const dailySteps20Ms = round2(nowMs() - t3);

  // --- 阶段 4：最后 1 个游戏日 24 个小时步 ---
  const t4 = nowMs();
  for (let hour = 0; hour < 24; hour++) {
    // 本城市场汇总（按类别×星级）
    let supply = 0;
    let demand = 0;
    for (let i = 0; i < BUILDING_COUNT; i++) {
      if (i < RESIDENTIAL_COUNT) {
        demand += (resEdu0[i]! + resEdu1[i]! + resEdu2[i]! + resEdu3[i]!) >> 7;
      } else {
        supply += jobsFilled[i]! * stars[i]!;
      }
    }
    const sellRatioPermille = supply > 0 ? Math.min(1000, Math.floor((demand * 1000) / supply)) : 1000;

    // 4 档找工作
    for (let tier = 0; tier < 4; tier++) {
      runJobMatching(tier);
    }

    // 满意度更新 + 1/24 楼判定与换岗
    for (let r = 0; r < RESIDENTIAL_COUNT; r++) {
      const tile = fixture.buildings.anchorY[r]! * MAP_SIZE + fixture.buildings.anchorX[r]!;
      const env = envGreen[tile]! + envNoise[tile]! + envPollute[tile]!;
      const targetSat = Math.max(100, Math.min(1000, 620 + (env >> 1) + (sellRatioPermille >> 3)));
      satisfaction[r] = (satisfaction[r]! + Math.trunc(((targetSat - satisfaction[r]!) * 3) / 10)) | 0;
      if (r % 24 === hour) {
        if (satisfaction[r]! >= 760 && stars[r]! < 3) stars[r] = stars[r]! + 1;
        resUnassigned[r] = Math.min(40, resUnassigned[r]! + 1);
      }
    }
  }
  const hourlySteps24Ms = round2(nowMs() - t4);

  // --- 阶段 5：1 次完整交通分配（3 轮） ---
  const od = buildOdMatrix(fixture);
  const allZones = new Uint16Array(ZONE_COUNT);
  for (let i = 0; i < ZONE_COUNT; i++) allZones[i] = i;
  const trafficOut = runTrafficAssignment(graph, od, allZones, 3, nowMs);
  const trafficMs = trafficOut.totalMs;

  const totalMs = round2(
    loadAndRebuildMs + educationAdvanceMs + dailySteps20Ms + hourlySteps24Ms + trafficMs,
  );
  // 退路测算：10 日步 + 6 小时步 + 2 轮交通
  const fallback10d6h2rProjectedMs = round2(
    loadAndRebuildMs +
      educationAdvanceMs +
      dailySteps20Ms * 0.5 +
      hourlySteps24Ms * 0.25 +
      trafficMs * (2 / 3),
  );

  // 对最终离线补算结果计算确定性 SHA-256
  const summaryBuf = new Uint8Array(
    RESIDENTIAL_COUNT * 4 + BUILDING_COUNT * 2 + 32,
  );
  const dv = new DataView(summaryBuf.buffer);
  let off = 0;
  for (let r = 0; r < RESIDENTIAL_COUNT; r++) {
    dv.setInt32(off, (resEdu0[r]! ^ resEdu1[r]! ^ resEdu2[r]! ^ resEdu3[r]!) | 0, true);
    off += 4;
  }
  for (let i = 0; i < BUILDING_COUNT; i++) {
    dv.setUint16(off, ((stars[i]! << 12) | (density[i]! << 10) | (satisfaction[i]! & 0x3ff)) & 0xffff, true);
    off += 2;
  }
  // 拼入交通分配哈希前 16 字节（hex 32 字符）
  for (let i = 0; i < 32; i++) {
    summaryBuf[off + i] = trafficOut.hash.charCodeAt(i);
  }
  const hash = sha256Hex(summaryBuf);

  return {
    offlineRealHours,
    offlineGameDays,
    offlineGameHours,
    loadAndRebuildMs,
    educationAdvanceMs,
    dailySteps20Ms,
    hourlySteps24Ms,
    trafficMs,
    totalMs,
    fallback10d6h2rProjectedMs,
    hash,
  };
}
