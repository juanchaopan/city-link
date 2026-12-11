/**
 * 256×256 满城确定性测试夹具（约 1 万栋楼、4 万组就业分配、4096 路网节点、100 设施、3000 环境源）。
 * 所有数据均由固定种子整数算法生成，确保 Node / 安卓 / iOS 输入完全一致。
 */

import type {
  SyncBuilding,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  ZonePatch,
} from '@city-link/protocol';
import { createInitialCitySave } from '@city-link/sim';
import type { CitySaveData } from '@city-link/sim';
import {
  CHUNK_SIZE,
  MAP_SIZE,
  WATER_NONE,
  createCountry,
  decodeSurfaceWater,
  generateSlot,
} from '@city-link/terrain';
import type { TerrainData } from '@city-link/terrain';
import { createDeterministicRng } from './prng';

export const PROBE_SEED = 20261210;
export const ZONE_GRID = MAP_SIZE / CHUNK_SIZE; // 16
export const ZONE_COUNT = ZONE_GRID * ZONE_GRID; // 256
export const ROAD_GRID = 64; // 每 4 格一个路口 → 64×64 = 4096 路网节点
export const ROAD_NODE_COUNT = ROAD_GRID * ROAD_GRID; // 4096
export const BUILDING_COUNT = 10_000;
export const RESIDENTIAL_COUNT = 6_000;
export const BUSINESS_COUNT = BUILDING_COUNT - RESIDENTIAL_COUNT; // 4000
export const ASSIGNMENT_COUNT = 40_000;
export const SERVICE_FACILITY_COUNT = 100;
export const ENV_SOURCE_COUNT = 3_000;

/** 压缩邻接表（CSR）路网图，零对象分配适合高频 Dijkstra。 */
export interface RoadGraph {
  nodeCount: number;
  edgeCount: number;
  /** 节点对应地图坐标（0..255）。 */
  nodeX: Uint8Array;
  nodeY: Uint8Array;
  /** 节点所属交通小区（0..255）。 */
  nodeZone: Uint8Array;
  /** 每个交通小区的代表路口节点（0..4095）。 */
  zoneCenterNode: Uint16Array;
  /** CSR 行偏移（长度 nodeCount + 1）。 */
  head: Int32Array;
  /** 每条有向边的终点节点。 */
  to: Uint16Array;
  /** 每条有向边的起点节点。 */
  from: Uint16Array;
  /** 边长（单位：格 * 10，便于斜路 14 整数表示）。 */
  lengthDeci: Uint16Array;
  /** 自由流通行时间（整数十分之一秒，最小 10）。 */
  freeFlowTime: Uint16Array;
  /** 路段容量（标准车次/日）。 */
  capacity: Uint32Array;
  /** 终点路口容量（标准车次/日）。 */
  intersectionCap: Uint32Array;
  /** 边等级：0=双车道, 1=四车道, 2=六车道, 3=高速。 */
  grade: Uint8Array;
}

/** 按列存储的 1 万栋楼模拟状态（对齐 sim-impl 第 3/4 节）。 */
export interface ColumnarBuildings {
  count: number;
  resCount: number;
  /** 0=住宅, 1=商业, 2=工业, 3=农业 */
  type: Uint8Array;
  anchorX: Uint8Array;
  anchorY: Uint8Array;
  width: Uint8Array;
  depth: Uint8Array;
  /** 门口所挂路网节点（0..4095）。 */
  doorNode: Uint16Array;
  /** 所属交通小区（0..255）。 */
  zoneId: Uint8Array;
  /** 密度：1=低, 2=中, 3=高 */
  density: Uint8Array;
  /** 星级：1..3 */
  stars: Uint8Array;
  /** 样式变体（渲染用，0..15）。 */
  styleVariant: Uint8Array;
  /** 住宅 4 档学历人数（定点数 * 100 便于无损整数推进，仅 0..resCount-1 有效）。 */
  resEdu0: Int32Array;
  resEdu1: Int32Array;
  resEdu2: Int32Array;
  resEdu3: Int32Array;
  /** 未分配人数（仅住宅）。 */
  resUnassigned: Int32Array;
  /** 住宅满意度（0..1000）。 */
  satisfaction: Int16Array;
  /** 住宅环境分（-500..500）。 */
  envScore: Int16Array;
  /** 商业/工业/农业空余岗位与总岗位（按楼索引）。 */
  jobsTotal: Uint16Array;
  jobsFilled: Uint16Array;
  /** 供水供电供气垃圾状态位（Uint16）。 */
  serviceBits: Uint16Array;
}

/** 4 万组就业分配表（按列存，对齐 sim-impl 第 4 节）。 */
export interface JobAssignments {
  count: number;
  resIndex: Uint16Array;
  bizIndex: Uint16Array;
  eduTier: Uint8Array;
  workers: Uint16Array;
  /** 公交出行比例（0..1000 整数千分比）。 */
  transitPermille: Uint16Array;
  /** 通勤时间（游戏分钟，Uint16）。 */
  commuteMin: Uint16Array;
}

export interface ServiceSource {
  x: Uint8Array;
  y: Uint8Array;
  radius: Uint8Array;
  bit: Uint8Array;
  doorNode: Uint16Array;
  capacity: Uint32Array;
}

export interface EnvSource {
  x: Uint8Array;
  y: Uint8Array;
  radius: Uint8Array;
  /** 0=绿化, 1=噪音, 2=污染, 3=尾气 */
  channel: Uint8Array;
  strength: Int16Array;
}

export interface FullCityFixture {
  terrain: TerrainData;
  terrainGzBytes: Uint8Array;
  roadGraph: RoadGraph;
  buildings: ColumnarBuildings;
  assignments: JobAssignments;
  services: ServiceSource;
  envSources: EnvSource;
  saveData: CitySaveData;
}

/** 生成 64×64 网格 + 高速干线 + 45° 斜路的 4096 节点 CSR 路网。 */
export function buildRoadGraph(terrain: TerrainData): RoadGraph {
  const nodeCount = ROAD_NODE_COUNT;
  const nodeX = new Uint8Array(nodeCount);
  const nodeY = new Uint8Array(nodeCount);
  const nodeZone = new Uint8Array(nodeCount);
  const zoneCenterNode = new Uint16Array(ZONE_COUNT);

  for (let gy = 0; gy < ROAD_GRID; gy++) {
    for (let gx = 0; gx < ROAD_GRID; gx++) {
      const idx = gy * ROAD_GRID + gx;
      const x = gx * 4 + 2;
      const y = gy * 4 + 2;
      nodeX[idx] = x;
      nodeY[idx] = y;
      nodeZone[idx] = (y >> 4) * ZONE_GRID + (x >> 4);
    }
  }

  for (let zy = 0; zy < ZONE_GRID; zy++) {
    for (let zx = 0; zx < ZONE_GRID; zx++) {
      const gx = zx * 4 + 2;
      const gy = zy * 4 + 2;
      zoneCenterNode[zy * ZONE_GRID + zx] = gy * ROAD_GRID + gx;
    }
  }

  const adjFrom: number[] = [];
  const adjTo: number[] = [];
  const adjLen: number[] = [];
  const adjTime: number[] = [];
  const adjCap: number[] = [];
  const adjIntCap: number[] = [];
  const adjGrade: number[] = [];
  const degree = new Int32Array(nodeCount);

  const pushDirEdge = (u: number, v: number, lenDeci: number, grade: number): void => {
    const ux = nodeX[u]!;
    const uy = nodeY[u]!;
    const vx = nodeX[v]!;
    const vy = nodeY[v]!;
    const hDiff = Math.abs(
      (terrain.heights[uy * MAP_SIZE + ux] ?? 0) - (terrain.heights[vy * MAP_SIZE + vx] ?? 0),
    );
    // 自由流速度随等级提升；坡度增加少量通行成本
    const speedFactor = grade === 3 ? 6 : grade === 2 ? 9 : grade === 1 ? 12 : 16;
    const freeFlow = Math.max(10, Math.floor((lenDeci * speedFactor) / 10) + hDiff * 8);
    const cap = grade === 3 ? 4800 : grade === 2 ? 2600 : grade === 1 ? 1600 : 900;
    const intCap = grade === 3 ? 7200 : grade === 2 ? 3600 : grade === 1 ? 2200 : 1200;

    adjFrom.push(u);
    adjTo.push(v);
    adjLen.push(lenDeci);
    adjTime.push(freeFlow);
    adjCap.push(cap);
    adjIntCap.push(intCap);
    adjGrade.push(grade);
    degree[u] = degree[u]! + 1;
  };

  for (let gy = 0; gy < ROAD_GRID; gy++) {
    for (let gx = 0; gx < ROAD_GRID; gx++) {
      const u = gy * ROAD_GRID + gx;
      const isHighwayRow = gy === 16 || gy === 48;
      const isHighwayCol = gx === 16 || gx === 48;
      const isArterialRow = gy % 8 === 0;
      const isArterialCol = gx % 8 === 0;

      if (gx + 1 < ROAD_GRID) {
        const v = u + 1;
        const grade = isHighwayRow ? 3 : isArterialRow ? 2 : gy % 2 === 0 ? 1 : 0;
        pushDirEdge(u, v, 40, grade);
        pushDirEdge(v, u, 40, grade);
      }
      if (gy + 1 < ROAD_GRID) {
        const v = u + ROAD_GRID;
        const grade = isHighwayCol ? 3 : isArterialCol ? 2 : gx % 2 === 0 ? 1 : 0;
        pushDirEdge(u, v, 40, grade);
        pushDirEdge(v, u, 40, grade);
      }
      // 每 4 格加部分 45° 斜路快速通道，使平均度贴近真实八方向路网（~17k 边）
      if (gx + 1 < ROAD_GRID && gy + 1 < ROAD_GRID && (gx + gy) % 4 === 0) {
        const v = u + ROAD_GRID + 1;
        pushDirEdge(u, v, 56, 1);
        pushDirEdge(v, u, 56, 1);
      }
    }
  }

  const head = new Int32Array(nodeCount + 1);
  for (let i = 0; i < nodeCount; i++) {
    head[i + 1] = head[i]! + degree[i]!;
  }
  const edgeCount = head[nodeCount]!;
  const to = new Uint16Array(edgeCount);
  const from = new Uint16Array(edgeCount);
  const lengthDeci = new Uint16Array(edgeCount);
  const freeFlowTime = new Uint16Array(edgeCount);
  const capacity = new Uint32Array(edgeCount);
  const intersectionCap = new Uint32Array(edgeCount);
  const grade = new Uint8Array(edgeCount);
  const cursor = new Int32Array(head);

  for (let i = 0; i < adjFrom.length; i++) {
    const u = adjFrom[i]!;
    const pos = cursor[u]!;
    cursor[u] = pos + 1;
    from[pos] = u;
    to[pos] = adjTo[i]!;
    lengthDeci[pos] = adjLen[i]!;
    freeFlowTime[pos] = adjTime[i]!;
    capacity[pos] = adjCap[i]!;
    intersectionCap[pos] = adjIntCap[i]!;
    grade[pos] = adjGrade[i]!;
  }

  return {
    nodeCount,
    edgeCount,
    nodeX,
    nodeY,
    nodeZone,
    zoneCenterNode,
    head,
    to,
    from,
    lengthDeci,
    freeFlowTime,
    capacity,
    intersectionCap,
    grade,
  };
}

/** 构建完整 256×256 满城测试夹具（可选传入已解码地形跳过重复地形生成）。 */
export function buildFullCityFixture(existingTerrain?: {
  terrain: TerrainData;
  terrainGzBytes: Uint8Array;
}): FullCityFixture {
  let terrain: TerrainData;
  let terrainGzBytes: Uint8Array;
  if (existingTerrain) {
    terrain = existingTerrain.terrain;
    terrainGzBytes = existingTerrain.terrainGzBytes;
  } else {
    const country = createCountry(PROBE_SEED, { regionCount: 1 });
    const slot = country.slots[0]!;
    const generated = generateSlot(country, slot);
    terrain = generated.terrain;
    terrainGzBytes = generated.encoded;
  }

  const roadGraph = buildRoadGraph(terrain);
  const rng = createDeterministicRng(PROBE_SEED ^ 0x51a7c3d1);

  // 收集全城可建格（避开水面与主干道路格）
  const buildableX: number[] = [];
  const buildableY: number[] = [];
  for (let y = 1; y < MAP_SIZE - 2; y += 2) {
    for (let x = 1; x < MAP_SIZE - 2; x += 2) {
      if (x % 4 === 2 || y % 4 === 2) continue;
      const surface = terrain.surface[y * MAP_SIZE + x] ?? 0;
      if (decodeSurfaceWater(surface) !== WATER_NONE) continue;
      buildableX.push(x);
      buildableY.push(y);
    }
  }

  // 确定性洗牌后取前 10,000 格放置楼
  const candidateCount = buildableX.length;
  const order = new Int32Array(candidateCount);
  for (let i = 0; i < candidateCount; i++) order[i] = i;
  for (let i = candidateCount - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }

  const buildings: ColumnarBuildings = {
    count: BUILDING_COUNT,
    resCount: RESIDENTIAL_COUNT,
    type: new Uint8Array(BUILDING_COUNT),
    anchorX: new Uint8Array(BUILDING_COUNT),
    anchorY: new Uint8Array(BUILDING_COUNT),
    width: new Uint8Array(BUILDING_COUNT),
    depth: new Uint8Array(BUILDING_COUNT),
    doorNode: new Uint16Array(BUILDING_COUNT),
    zoneId: new Uint8Array(BUILDING_COUNT),
    density: new Uint8Array(BUILDING_COUNT),
    stars: new Uint8Array(BUILDING_COUNT),
    styleVariant: new Uint8Array(BUILDING_COUNT),
    resEdu0: new Int32Array(RESIDENTIAL_COUNT),
    resEdu1: new Int32Array(RESIDENTIAL_COUNT),
    resEdu2: new Int32Array(RESIDENTIAL_COUNT),
    resEdu3: new Int32Array(RESIDENTIAL_COUNT),
    resUnassigned: new Int32Array(RESIDENTIAL_COUNT),
    satisfaction: new Int16Array(BUILDING_COUNT),
    envScore: new Int16Array(BUILDING_COUNT),
    jobsTotal: new Uint16Array(BUILDING_COUNT),
    jobsFilled: new Uint16Array(BUILDING_COUNT),
    serviceBits: new Uint16Array(BUILDING_COUNT),
  };

  const syncBuildings: SyncBuilding[] = new Array<SyncBuilding>(BUILDING_COUNT);
  const categories = ['res_apt', 'com_mall', 'ind_mfg', 'agr_farm'] as const;
  const types = ['residential', 'commercial', 'industrial', 'agricultural'] as const;
  const densities = ['low', 'medium', 'high'] as const;

  for (let i = 0; i < BUILDING_COUNT; i++) {
    const slotIdx = order[i % candidateCount]!;
    const x = buildableX[slotIdx]!;
    const y = buildableY[slotIdx]!;
    const isRes = i < RESIDENTIAL_COUNT;
    const bType = isRes ? 0 : 1 + (i % 3); // 商/工/农均匀分布
    const densityIdx = rng.nextInt(3); // 0..2
    const density = densityIdx + 1;
    const stars = 1 + rng.nextInt(3);
    const w = density === 3 ? 2 : 1 + rng.nextInt(2);
    const d = density === 3 ? 2 : 1 + rng.nextInt(2);
    const gx = Math.min(ROAD_GRID - 1, x >> 2);
    const gy = Math.min(ROAD_GRID - 1, y >> 2);
    const door = gy * ROAD_GRID + gx;
    const zone = (y >> 4) * ZONE_GRID + (x >> 4);

    buildings.type[i] = bType;
    buildings.anchorX[i] = x;
    buildings.anchorY[i] = y;
    buildings.width[i] = w;
    buildings.depth[i] = d;
    buildings.doorNode[i] = door;
    buildings.zoneId[i] = zone;
    buildings.density[i] = density;
    buildings.stars[i] = stars;
    buildings.styleVariant[i] = (bType * 4 + densityIdx + (stars - 1)) & 15;
    buildings.satisfaction[i] = 550 + rng.nextInt(350);
    buildings.envScore[i] = rng.range(-120, 260);
    buildings.serviceBits[i] = 0x00ff;

    let resByEdu: [number, number, number, number] = [0, 0, 0, 0];
    let jobsByStars: [number, number, number, number] = [0, 0, 0, 0];

    if (isRes) {
      const e0 = 8 + rng.nextInt(16) * density;
      const e1 = 10 + rng.nextInt(20) * density;
      const e2 = 6 + rng.nextInt(14) * density;
      const e3 = 2 + rng.nextInt(8) * density;
      buildings.resEdu0[i] = e0 * 100;
      buildings.resEdu1[i] = e1 * 100;
      buildings.resEdu2[i] = e2 * 100;
      buildings.resEdu3[i] = e3 * 100;
      buildings.resUnassigned[i] = rng.nextInt(12);
      resByEdu = [e0, e1, e2, e3];
    } else {
      const j0 = 6 + rng.nextInt(15) * density;
      const j1 = 8 + rng.nextInt(18) * density;
      const j2 = 4 + rng.nextInt(12) * density;
      const j3 = 2 + rng.nextInt(6) * density;
      const total = j0 + j1 + j2 + j3;
      buildings.jobsTotal[i] = total;
      buildings.jobsFilled[i] = Math.floor((total * 85) / 100);
      jobsByStars = [j0, j1, j2, j3];
    }

    syncBuildings[i] = {
      id: 10_000 + i,
      type: types[bType]!,
      anchorX: x,
      anchorY: y,
      width: w,
      depth: d,
      doorRoadId: 100 + (door % 2000),
      category: categories[bType]!,
      variant: rng.nextInt(6),
      styleSeed: rng.nextU32(),
      growthCount: 1 + rng.nextInt(5),
      density: densities[densityIdx]!,
      stars,
      residentsByEdu: resByEdu,
      jobsByStars,
      status: 'active',
      statusSince: 1_760_000_000_000 + i * 1_000,
    };
  }

  // 4 万组就业分配表（每栋住宅约 6–7 组）
  const assignments: JobAssignments = {
    count: ASSIGNMENT_COUNT,
    resIndex: new Uint16Array(ASSIGNMENT_COUNT),
    bizIndex: new Uint16Array(ASSIGNMENT_COUNT),
    eduTier: new Uint8Array(ASSIGNMENT_COUNT),
    workers: new Uint16Array(ASSIGNMENT_COUNT),
    transitPermille: new Uint16Array(ASSIGNMENT_COUNT),
    commuteMin: new Uint16Array(ASSIGNMENT_COUNT),
  };

  for (let i = 0; i < ASSIGNMENT_COUNT; i++) {
    const resIdx = i % RESIDENTIAL_COUNT;
    const bizIdx = RESIDENTIAL_COUNT + rng.nextInt(BUSINESS_COUNT);
    assignments.resIndex[i] = resIdx;
    assignments.bizIndex[i] = bizIdx;
    assignments.eduTier[i] = i & 3;
    assignments.workers[i] = 2 + rng.nextInt(14);
    assignments.transitPermille[i] = rng.nextInt(450);
    assignments.commuteMin[i] = 12 + rng.nextInt(42);
  }

  // 100 座公共服务/水电设施（覆盖半径 20 格，约 1300 格/座）
  const services: ServiceSource = {
    x: new Uint8Array(SERVICE_FACILITY_COUNT),
    y: new Uint8Array(SERVICE_FACILITY_COUNT),
    radius: new Uint8Array(SERVICE_FACILITY_COUNT),
    bit: new Uint8Array(SERVICE_FACILITY_COUNT),
    doorNode: new Uint16Array(SERVICE_FACILITY_COUNT),
    capacity: new Uint32Array(SERVICE_FACILITY_COUNT),
  };
  for (let i = 0; i < SERVICE_FACILITY_COUNT; i++) {
    const sx = 12 + rng.nextInt(MAP_SIZE - 24);
    const sy = 12 + rng.nextInt(MAP_SIZE - 24);
    services.x[i] = sx;
    services.y[i] = sy;
    services.radius[i] = 20;
    services.bit[i] = 1 << (i % 5);
    services.doorNode[i] = (sy >> 2) * ROAD_GRID + (sx >> 2);
    services.capacity[i] = 6_000 + rng.nextInt(8_000);
  }

  // 3000 个环境源（半径 8 格，约 200 格/源，对齐 sim-impl 第 7 节）
  const envSources: EnvSource = {
    x: new Uint8Array(ENV_SOURCE_COUNT),
    y: new Uint8Array(ENV_SOURCE_COUNT),
    radius: new Uint8Array(ENV_SOURCE_COUNT),
    channel: new Uint8Array(ENV_SOURCE_COUNT),
    strength: new Int16Array(ENV_SOURCE_COUNT),
  };
  for (let i = 0; i < ENV_SOURCE_COUNT; i++) {
    envSources.x[i] = 8 + rng.nextInt(MAP_SIZE - 16);
    envSources.y[i] = 8 + rng.nextInt(MAP_SIZE - 16);
    envSources.radius[i] = 8;
    envSources.channel[i] = i & 3;
    envSources.strength[i] = (i & 3) === 0 ? 40 : -35;
  }

  // 构造真实的 CitySaveData（用于 CTSV v1 满城存档实测）
  const saveData = createInitialCitySave({
    saveSeq: 120,
    simTime: 24 * 60 * 15, // 第 15 游戏日
    money: 45_678_900,
    creditsApplied: 42,
    flags: 0x0000_0003,
  });

  // 256×256 分区 RLE 补丁（约 800 段连续分区，覆盖满城）
  const zonePatches: ZonePatch[] = [];
  const zoneTypes = ['residential', 'commercial', 'industrial', 'agricultural', 'park'] as const;
  for (let row = 0; row < 200; row++) {
    for (let seg = 0; seg < 4; seg++) {
      zonePatches.push({
        start: row * MAP_SIZE + seg * 64 + 4,
        count: 48,
        zone: zoneTypes[(row + seg) % zoneTypes.length]!,
        densityCap: densities[(row + seg) % 3]!,
      });
    }
  }
  saveData.zonePatches = zonePatches;
  saveData.buildings = syncBuildings;

  // 2,500 条道路段（合计 ~13,000 路面格，对齐 sim-impl 估算）
  const roads: SyncRoadSegment[] = [];
  const roadGrades = ['two_lane', 'four_lane', 'highway'] as const;
  for (let i = 0; i < 2_500; i++) {
    const startTile = (i * 23) % (MAP_SIZE * MAP_SIZE - 8);
    const len = 4 + (i % 4);
    const tiles: number[] = [];
    for (let k = 0; k < len; k++) tiles.push(startTile + k);
    roads.push({
      id: 100 + i,
      grade: roadGrades[i % 3]!,
      elevated: i % 15 === 0,
      tiles,
      length: len,
    });
  }
  saveData.roads = roads;

  // 200 条铁路段
  const rails: SyncRailSegment[] = [];
  for (let i = 0; i < 200; i++) {
    const startTile = (i * 197) % (MAP_SIZE * MAP_SIZE - 10);
    const tiles = [startTile, startTile + 1, startTile + 2, startTile + 3, startTile + 4];
    rails.push({ id: 5_000 + i, tiles, length: tiles.length });
  }
  saveData.rails = rails;

  // 150 个公共设施/公用事业对象
  const objects: SyncFacilityObject[] = [];
  const subtypes = ['policeStation', 'fireStation', 'hospital', 'primarySchool', 'powerPlant', 'waterPlant'] as const;
  for (let i = 0; i < 150; i++) {
    objects.push({
      id: 6_000 + i,
      kind: i % 3 === 0 ? 'utility_plant' : 'public_service',
      subtype: subtypes[i % subtypes.length]!,
      level: 1 + (i % 3),
      anchorX: 10 + ((i * 17) % 230),
      anchorY: 10 + ((i * 29) % 230),
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 1_760_000_000_000,
      finishAt: 1_760_000_060_000,
    });
  }
  saveData.objects = objects;

  // 20 个在建工程
  const constructions: SyncConstruction[] = [];
  for (let i = 0; i < 20; i++) {
    constructions.push({
      id: 9_000 + i,
      objectId: 6_000 + i,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 250_000,
      startedAt: 1_760_010_000_000,
      finishAt: 1_760_010_180_000,
      undoUntil: 1_760_010_010_000,
    });
  }
  saveData.constructions = constructions;

  return {
    terrain,
    terrainGzBytes,
    roadGraph,
    buildings,
    assignments,
    services,
    envSources,
    saveData,
  };
}
