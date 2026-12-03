// 全国不规则多地区布局、跨地区口岸与 100% 连通的全国河网生成树（纯整数确定性）。

import { createRng, hash1D, hash2D } from './fixed.mjs';

export const DIRS = ['N', 'E', 'S', 'W'];
export const DX = { N: 0, E: 1, S: 0, W: -1 };
export const DY = { N: -1, E: 0, S: 1, W: 0 };
export const OPP = { N: 'S', E: 'W', S: 'N', W: 'E' };
export const LEFT = { N: 'W', W: 'S', S: 'E', E: 'N' };
export const RIGHT = { N: 'E', E: 'S', S: 'W', W: 'N' };

export const REGION_SIZE = 4; // 每个地区 4×4 = 16 个位置

// 6 种跨越北中南 3 个气候带的不规则 4 地区拼图（ry=0 寒冷，ry=1 温和，ry=2 炎热）
const COUNTRY_SHAPES = [
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [1, 2],
  ], // S 型
  [
    [1, 0],
    [0, 1],
    [1, 1],
    [0, 2],
  ], // Z 型
  [
    [0, 0],
    [0, 1],
    [1, 1],
    [0, 2],
  ], // T 型
  [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, 2],
  ], // 反 T 型
  [
    [0, 0],
    [1, 0],
    [1, 1],
    [1, 2],
  ], // L 型
  [
    [0, 0],
    [0, 1],
    [0, 2],
    [1, 2],
  ], // J 型
];

const CLIMATES_BY_ROW = ['cold', 'temperate', 'hot'];

function slotKey(gx, gy) {
  return `${gx},${gy}`;
}

function edgeKey(ax, ay, bx, by) {
  if (ax < bx || (ax === bx && ay < by)) return `${ax},${ay}:${bx},${by}`;
  return `${bx},${by}:${ax},${ay}`;
}

// 为整条共享边（两个相邻位置之间）分配避开海岸、角点与河口的确定性保底可建区间
function computeSharedCorridor(seed, ax, ay, bx, by, hasCoastStart, hasCoastEnd, riverOffset, N) {
  const safeMin = hasCoastStart ? 66 : 22;
  const safeMax = hasCoastEnd ? N - 66 : N - 22;
  const corridorLen = 36;
  const halfLen = corridorLen >> 1;

  if (riverOffset < 0) {
    const lo = safeMin + halfLen;
    const hi = safeMax - halfLen;
    const h = hash2D(seed ^ 0x51a7c3, ax * 31 + bx, ay * 37 + by);
    const center = lo + (h % Math.max(1, hi - lo + 1));
    return [center - halfLen, center + halfLen - 1];
  }

  // 有河穿过：避开河口中心至少 24 格，取较宽的一侧放置保底区间
  const gap = 24;
  const leftLo = safeMin;
  const leftHi = riverOffset - gap;
  const rightLo = riverOffset + gap;
  const rightHi = safeMax;

  const leftSpan = leftHi - leftLo;
  const rightSpan = rightHi - rightLo;

  let bandLo;
  let bandHi;
  if (leftSpan >= rightSpan) {
    bandLo = leftLo;
    bandHi = leftHi;
  } else {
    bandLo = rightLo;
    bandHi = rightHi;
  }

  const avail = bandHi - bandLo;
  const actualLen = avail < corridorLen ? Math.max(28, avail) : corridorLen;
  const slack = Math.max(0, avail - actualLen);
  const h = hash2D(seed ^ 0x73b91f, ax * 17 + bx, ay * 29 + by);
  const start = bandLo + (slack > 0 ? h % (slack + 1) : 0);
  return [start, start + actualLen - 1];
}

// 在安全区间内为共享边挑选河口偏移，同时错开对边河口（差值 >= 48 格）
function pickRiverOffset(rng, hasCoastStart, hasCoastEnd, avoidOffsets, N) {
  const minOff = hasCoastStart ? 82 : 56;
  const maxOff = hasCoastEnd ? N - 82 : N - 56;
  const minStagger = 48;

  let bestOff = (minOff + maxOff) >> 1;
  let bestMinDist = -1;

  for (let tries = 0; tries < 24; tries++) {
    const cand = rng.nextRange(minOff, maxOff);
    let minDist = 999;
    for (let i = 0; i < avoidOffsets.length; i++) {
      const d = cand > avoidOffsets[i] ? cand - avoidOffsets[i] : avoidOffsets[i] - cand;
      if (d < minDist) minDist = d;
    }
    if (minDist >= minStagger) return cand;
    if (minDist > bestMinDist) {
      bestMinDist = minDist;
      bestOff = cand;
    }
  }
  return bestOff;
}

// 生成不规则多地区国家与 100% 覆盖的全国河网生成树
export function createCountry(seed, options = {}) {
  const N = options.N ?? 256;
  const rng = createRng((seed ^ 0x13579bdf) >>> 0);

  // 1. 选定不规则 4 地区形状（跨北中南 3 气候带）
  const shapeIdx = options.shapeIndex ?? rng.nextInt(COUNTRY_SHAPES.length);
  const shapeCoords = COUNTRY_SHAPES[shapeIdx % COUNTRY_SHAPES.length];

  const regions = [];
  const regionMap = new Map();
  let maxRx = 0;
  let maxRy = 0;

  for (let i = 0; i < shapeCoords.length; i++) {
    const [rx, ry] = shapeCoords[i];
    if (rx > maxRx) maxRx = rx;
    if (ry > maxRy) maxRy = ry;
    const region = {
      id: i,
      rx,
      ry,
      climate: CLIMATES_BY_ROW[ry] || 'temperate',
      outerSides: {}, // side -> 'coast' | 'mountain'
      slots: [],
    };
    regions.push(region);
    regionMap.set(`${rx},${ry}`, region);
  }

  // 2. 收集全部地区外边界并分配 1~3 面海岸，保证既有沿海地区也有纯内陆地区
  const outerRegionEdges = [];
  for (const reg of regions) {
    for (const dir of DIRS) {
      const nKey = `${reg.rx + DX[dir]},${reg.ry + DY[dir]}`;
      if (!regionMap.has(nKey)) {
        reg.outerSides[dir] = 'mountain';
        outerRegionEdges.push({ region: reg, dir });
      }
    }
  }

  // 按方位分组外边，随机选 1~2 个方位上的连续外边作为海岸，并确保沿海地区数 ∈ [1, regions.length - 1]
  // 偏向东/南/西，给炎热和温和/寒冷都提供合理的沿海分布
  const candidateDirs = ['E', 'S', 'W', 'N'];
  // 确定性洗牌
  for (let i = candidateDirs.length - 1; i > 0; i--) {
    const j = rng.nextInt(i + 1);
    const tmp = candidateDirs[i];
    candidateDirs[i] = candidateDirs[j];
    candidateDirs[j] = tmp;
  }

  const targetCoastRegions = rng.nextRange(1, Math.min(3, regions.length - 1));
  const coastalRegionIds = new Set();

  // 先选一个主海岸方向，再按需补充相邻外边，保证恰好 1..targetCoastRegions 个地区沿海且留出纯内陆地区
  for (const dir of candidateDirs) {
    if (coastalRegionIds.size >= targetCoastRegions) break;
    const matching = outerRegionEdges.filter((e) => e.dir === dir);
    for (const edge of matching) {
      if (coastalRegionIds.size >= targetCoastRegions && !coastalRegionIds.has(edge.region.id)) {
        continue;
      }
      // 避免单个地区三面以上全是海，保证建城空间
      const currentCoasts = DIRS.filter((d) => edge.region.outerSides[d] === 'coast').length;
      if (currentCoasts >= 2) continue;
      edge.region.outerSides[edge.dir] = 'coast';
      coastalRegionIds.add(edge.region.id);
      if (coastalRegionIds.size >= targetCoastRegions && rng.nextInt(3) !== 0) break;
    }
  }

  // 保底：若因顺序原因没有沿海地区，强制给最南或最东地区设一面海岸
  if (coastalRegionIds.size === 0 && outerRegionEdges.length > 0) {
    outerRegionEdges[0].region.outerSides[outerRegionEdges[0].dir] = 'coast';
    coastalRegionIds.add(outerRegionEdges[0].region.id);
  }
  // 保底：如果所有地区都变成沿海，撤掉最后一个地区的海岸，保证存在纯内陆地区
  if (coastalRegionIds.size >= regions.length) {
    const lastReg = regions[regions.length - 1];
    for (const dir of DIRS) {
      if (lastReg.outerSides[dir] === 'coast') lastReg.outerSides[dir] = 'mountain';
    }
    coastalRegionIds.delete(lastReg.id);
  }

  // 3. 建立全国全部位置（每地区 4×4 = 16 个位置）
  const slots = [];
  const slotMap = new Map();
  let nextSlotId = 0;

  for (const reg of regions) {
    for (let sy = 0; sy < REGION_SIZE; sy++) {
      for (let sx = 0; sx < REGION_SIZE; sx++) {
        const gx = reg.rx * REGION_SIZE + sx;
        const gy = reg.ry * REGION_SIZE + sy;
        const slot = {
          id: nextSlotId++,
          regionId: reg.id,
          climate: reg.climate,
          slotX: sx,
          slotY: sy,
          gx,
          gy,
          edges: {},
          coastal: false,
          gateway: false,
          confluence: false,
          inland: false,
          riverDegree: 0,
          seaMouthSide: null,
          seaMouthOffset: -1,
        };
        slots.push(slot);
        reg.slots.push(slot);
        slotMap.set(slotKey(gx, gy), slot);
      }
    }
  }

  // 4. 初始化所有位置的 4 条边（外边为 coast/mountain，内边为 shared，跨地区边暂记 inter）
  for (const slot of slots) {
    const reg = regions[slot.regionId];
    for (const dir of DIRS) {
      const ngx = slot.gx + DX[dir];
      const ngy = slot.gy + DY[dir];
      const neighbor = slotMap.get(slotKey(ngx, ngy));
      if (!neighbor) {
        const outerType = reg.outerSides[dir] || 'mountain';
        slot.edges[dir] = {
          type: outerType,
          neighborId: -1,
          isGateway: false,
          riverOffset: -1,
          corridorStart: -1,
          corridorEnd: -1,
        };
        if (outerType === 'coast') slot.coastal = true;
      } else {
        const sameRegion = neighbor.regionId === slot.regionId;
        slot.edges[dir] = {
          type: sameRegion ? 'shared' : 'region_border',
          neighborId: neighbor.id,
          isGateway: false,
          riverOffset: -1,
          corridorStart: -1,
          corridorEnd: -1,
        };
      }
    }
  }

  // 5. 在每对相邻地区的共享边上生成 1~2 对面对面陆路口岸（gateway）
  const gateways = [];
  for (const reg of regions) {
    for (const dir of ['E', 'S']) {
      const other = regionMap.get(`${reg.rx + DX[dir]},${reg.ry + DY[dir]}`);
      if (!other) continue;
      // 收集这条地区界线上的 4 对面对面位置
      const pairs = [];
      for (let i = 0; i < REGION_SIZE; i++) {
        const aGx = dir === 'E' ? reg.rx * REGION_SIZE + (REGION_SIZE - 1) : reg.rx * REGION_SIZE + i;
        const aGy = dir === 'E' ? reg.ry * REGION_SIZE + i : reg.ry * REGION_SIZE + (REGION_SIZE - 1);
        const bGx = aGx + DX[dir];
        const bGy = aGy + DY[dir];
        const slotA = slotMap.get(slotKey(aGx, aGy));
        const slotB = slotMap.get(slotKey(bGx, bGy));
        if (slotA && slotB) pairs.push([slotA, slotB]);
      }
      // 随机选 1~2 对口岸（偏向中间位置，避开极端角点）
      const gwCount = rng.nextRange(1, 2);
      const indices = [1, 2, 0, 3];
      if (rng.nextInt(2) === 1) {
        const t = indices[0];
        indices[0] = indices[1];
        indices[1] = t;
      }
      for (let k = 0; k < gwCount && k < pairs.length; k++) {
        const [a, b] = pairs[indices[k]];
        a.edges[dir].type = 'gateway';
        a.edges[dir].isGateway = true;
        b.edges[OPP[dir]].type = 'gateway';
        b.edges[OPP[dir]].isGateway = true;
        a.gateway = true;
        b.gateway = true;
        gateways.push({ a: a.id, b: b.id, dir });
      }
    }
  }

  // 6. 生成 100% 覆盖全国每个位置的河网生成树（控制度数 <= 3，自然蜿蜒走向）
  const visited = new Uint8Array(slots.length);
  const degree = new Uint8Array(slots.length);
  const treeEdges = [];
  const visitedList = [];

  // 辅助：检查某边两端是否挨着海岸（决定河口和走廊需要避开海岸一端）
  const edgeCoastEnds = (slotA, dir) => {
    const slotB = slots[slotA.edges[dir].neighborId];
    if (dir === 'N' || dir === 'S') {
      // 边沿 X 方向（起点 W，终点 E）
      const startCoast = slotA.edges.W.type === 'coast' || slotB.edges.W.type === 'coast';
      const endCoast = slotA.edges.E.type === 'coast' || slotB.edges.E.type === 'coast';
      return [startCoast, endCoast];
    }
    // 边沿 Y 方向（起点 N，终点 S）
    const startCoast = slotA.edges.N.type === 'coast' || slotB.edges.N.type === 'coast';
    const endCoast = slotA.edges.S.type === 'coast' || slotB.edges.S.type === 'coast';
    return [startCoast, endCoast];
  };

  const connectRiver = (slotA, dir) => {
    const neighborId = slotA.edges[dir].neighborId;
    const slotB = slots[neighborId];
    const opp = OPP[dir];
    const [coastStart, coastEnd] = edgeCoastEnds(slotA, dir);

    const avoid = [];
    if (slotA.edges[opp].riverOffset >= 0) avoid.push(slotA.edges[opp].riverOffset);
    if (slotB.edges[dir].riverOffset >= 0) avoid.push(slotB.edges[dir].riverOffset);

    const offset = pickRiverOffset(rng, coastStart, coastEnd, avoid, N);
    slotA.edges[dir].riverOffset = offset;
    slotB.edges[opp].riverOffset = offset;
    degree[slotA.id]++;
    degree[slotB.id]++;
    treeEdges.push({ a: slotA.id, b: slotB.id, dir, offset });
  };

  // 从一个沿海位置起步（若无沿海则从中部起步），先走一条自然干流主干
  const coastalSlots = slots.filter((s) => s.coastal);
  const startSlot =
    coastalSlots.length > 0 ? coastalSlots[rng.nextInt(coastalSlots.length)] : slots[slots.length >> 1];
  visited[startSlot.id] = 1;
  visitedList.push(startSlot);

  // 如果起点沿海，记一个入海口方向
  if (startSlot.coastal) {
    const coastDirs = DIRS.filter((d) => startSlot.edges[d].type === 'coast');
    const cDir = coastDirs[rng.nextInt(coastDirs.length)];
    startSlot.seaMouthSide = cDir;
    startSlot.seaMouthOffset = rng.nextRange(80, N - 80);
  }

  // 检查候选格子周围已访问邻居数（尽量少贴边，防止视觉回环）
  const adjVisitedCount = (slot, ignoreId) => {
    let c = 0;
    for (const d of DIRS) {
      const nid = slot.edges[d].neighborId;
      if (nid >= 0 && nid !== ignoreId && visited[nid]) c++;
    }
    return c;
  };

  // 第一段：带惯性的蜿蜒主干漫步
  {
    let cur = startSlot;
    let heading = DIRS[rng.nextInt(4)];
    const trunkTarget = Math.min(slots.length - 1, 16 + rng.nextInt(12));
    for (let step = 0; step < trunkTarget; step++) {
      const roll = rng.nextInt(100);
      const order =
        roll < 52
          ? [heading, LEFT[heading], RIGHT[heading], OPP[heading]]
          : roll < 76
            ? [LEFT[heading], heading, RIGHT[heading], OPP[heading]]
            : [RIGHT[heading], heading, LEFT[heading], OPP[heading]];
      let moved = false;
      for (const dir of order) {
        const nid = cur.edges[dir].neighborId;
        if (nid < 0 || visited[nid]) continue;
        if (degree[cur.id] >= 3) continue;
        if (adjVisitedCount(slots[nid], cur.id) > 0 && step < trunkTarget - 4) continue;
        connectRiver(cur, dir);
        visited[nid] = 1;
        cur = slots[nid];
        visitedList.push(cur);
        heading = dir;
        moved = true;
        break;
      }
      if (!moved) break;
    }
  }

  // 第二段：逐步生长覆盖剩余 100% 位置（优先延伸末端形成长河，适量制造度=3 汇合处，严格避免度=4）
  let confluenceCount = 0;
  const maxConfluences = Math.max(4, (slots.length * 22) / 100 | 0); // 约 18~22% 的汇合处

  while (visitedList.length < slots.length) {
    // 收集所有可扩展的边界边：(fromSlot, dir, toSlot, priority)
    const tipCandidates = [];
    const branchCandidates = [];
    const fallbackCandidates = [];

    for (let i = 0; i < visitedList.length; i++) {
      const u = visitedList[i];
      const deg = degree[u.id];
      for (const dir of DIRS) {
        const nid = u.edges[dir].neighborId;
        if (nid < 0 || visited[nid]) continue;
        const v = slots[nid];
        const tight = adjVisitedCount(v, u.id);
        if (deg <= 1) {
          tipCandidates.push([u, dir, v, tight]);
        } else if (deg === 2) {
          branchCandidates.push([u, dir, v, tight]);
        } else {
          fallbackCandidates.push([u, dir, v, tight]);
        }
      }
    }

    let pool = null;
    // 在末端延伸与汇合处分支间做均衡选择
    if (tipCandidates.length > 0 && branchCandidates.length > 0) {
      const wantBranch = confluenceCount < maxConfluences && rng.nextInt(100) < 30;
      pool = wantBranch ? branchCandidates : tipCandidates;
    } else if (tipCandidates.length > 0) {
      pool = tipCandidates;
    } else if (branchCandidates.length > 0) {
      pool = branchCandidates;
    } else {
      pool = fallbackCandidates;
    }

    // 偏向不贴近已有河段的候选
    let minTight = 99;
    for (let i = 0; i < pool.length; i++) {
      if (pool[i][3] < minTight) minTight = pool[i][3];
    }
    const best = pool.filter((item) => item[3] === minTight);
    const chosen = best[rng.nextInt(best.length)];
    const [u, dir, v] = chosen;
    const prevDeg = degree[u.id];
    connectRiver(u, dir);
    if (prevDeg === 2 && degree[u.id] === 3) confluenceCount++;
    visited[v.id] = 1;
    visitedList.push(v);
  }

  // 7. 为每条共享边计算确定性可建走廊（保证相邻位置看到完全相同的走廊区间）
  const doneEdges = new Set();
  for (const slot of slots) {
    for (const dir of DIRS) {
      const e = slot.edges[dir];
      if (e.neighborId < 0) continue;
      const other = slots[e.neighborId];
      const ek = edgeKey(slot.gx, slot.gy, other.gx, other.gy);
      if (doneEdges.has(ek)) continue;
      doneEdges.add(ek);

      const [coastStart, coastEnd] = edgeCoastEnds(slot, dir);
      const [cStart, cEnd] = computeSharedCorridor(
        seed,
        slot.gx,
        slot.gy,
        other.gx,
        other.gy,
        coastStart,
        coastEnd,
        e.riverOffset,
        N,
      );
      e.corridorStart = cStart;
      e.corridorEnd = cEnd;
      const oppE = other.edges[OPP[dir]];
      oppE.corridorStart = cStart;
      oppE.corridorEnd = cEnd;
    }
  }

  // 8. 标注每个位置的河网度数、沿海叶子入海口、以及位置类型标志
  for (const slot of slots) {
    slot.riverDegree = degree[slot.id];
    if (slot.coastal && slot.riverDegree === 1 && !slot.seaMouthSide) {
      // 约 45% 的沿海叶子位置直接顺流入海，其余在城内汇入源头湖
      if ((hash1D(seed ^ 0x99a1b, slot.id) & 15) < 7) {
        const coastDirs = DIRS.filter((d) => slot.edges[d].type === 'coast');
        const cDir = coastDirs[hash1D(seed ^ 0x44f21, slot.id) % coastDirs.length];
        slot.seaMouthSide = cDir;
        slot.seaMouthOffset = 72 + (hash1D(seed ^ 0x55e32, slot.id) % (N - 144));
      }
    }
    slot.confluence = slot.riverDegree >= 3;
    slot.inland = !slot.coastal && !slot.gateway && !slot.confluence;
  }

  // 9. 构建全国河网数据（slot_entries + 摘要）
  const slotEntries = slots.map((s) => ({
    slotId: s.id,
    regionId: s.regionId,
    gx: s.gx,
    gy: s.gy,
    entries: DIRS.filter((d) => s.edges[d].riverOffset >= 0).map((d) => ({
      side: d,
      offset: s.edges[d].riverOffset,
      neighborId: s.edges[d].neighborId,
    })),
    seaMouth: s.seaMouthSide ? { side: s.seaMouthSide, offset: s.seaMouthOffset } : null,
  }));

  return {
    seed: seed >>> 0,
    N,
    gridW: (maxRx + 1) * REGION_SIZE,
    gridH: (maxRy + 1) * REGION_SIZE,
    regions,
    slots,
    slotMap,
    gateways,
    riverNetwork: {
      treeEdges,
      slotEntries,
    },
  };
}

// 供边界系统使用：确定性地查询全国网格任意角点 (cgx, cgy) 的统一高度
export function cornerHeightAt(country, cgx, cgy, maxLevel, slopeRun) {
  // 检查与该角点相邻的最多 4 个位置 (cgx-1..cgx, cgy-1..cgy)
  let touchesCoast = false;
  let touchesMountain = false;
  let nearestCoastSlots = 99;

  const probes = [
    [cgx - 1, cgy - 1, 'E', 'S'],
    [cgx, cgy - 1, 'W', 'S'],
    [cgx - 1, cgy, 'E', 'N'],
    [cgx, cgy, 'W', 'N'],
  ];

  for (const [sx, sy, hSide, vSide] of probes) {
    const slot = country.slotMap.get(`${sx},${sy}`);
    if (!slot) continue;
    const eH = slot.edges[hSide];
    const eV = slot.edges[vSide];
    if (eH.type === 'coast' || eV.type === 'coast') touchesCoast = true;
    if (eH.type === 'mountain' || eV.type === 'mountain') touchesMountain = true;
  }

  if (touchesCoast) return 0;

  // 若外山边靠近海岸角，用 1 格距保底不冲突（角点距海岸至少 256 格，此处只需判定是否碰海岸）
  if (touchesMountain) {
    // 若同一角点也贴近相邻位置的海岸（对角斜接），压低到 1 防冲突
    for (let dy = -1; dy <= 0; dy++) {
      for (let dx = -1; dx <= 0; dx++) {
        const s = country.slotMap.get(`${cgx + dx},${cgy + dy}`);
        if (s && s.coastal) nearestCoastSlots = 0;
      }
    }
    if (nearestCoastSlots === 0) return Math.min(maxLevel, Math.max(1, maxLevel - 1));
    return maxLevel;
  }

  // 内部角点：使用平缓的 1 级平台（或大高层下的 1~2），避免角点形成陡峭尖峰
  const h = hash2D(country.seed ^ 0x2c4e8a, cgx, cgy) & 7;
  if (maxLevel >= 4 && slopeRun === 1 && h === 0) return 2;
  return 1;
}
