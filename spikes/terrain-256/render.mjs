// 256×256 地形与 4×4 地区拼图渲染脚本（输出 3 气候带 1024×1024 地区图与 4 类位置 512×512 细节图）。

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCountry, DIRS, REGION_SIZE } from './country.mjs';
import { DEFAULT_PARAMS, generateSlot } from './terrain.mjs';
import {
  SHAPE_FLAT,
  SHAPE_SADDLE,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
  getEdgeBit,
  tileShapeKind,
} from './verify.mjs';
import { writePng } from './png.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = join(HERE, 'out');

// 各气候带按高度层 [0..5] 的陆地配色
const PALETTES = {
  cold: [
    [176, 198, 178],
    [156, 182, 162],
    [142, 162, 152],
    [164, 172, 178],
    [206, 214, 222],
    [238, 244, 248],
  ],
  temperate: [
    [154, 198, 128],
    [136, 184, 114],
    [122, 166, 102],
    [142, 156, 108],
    [166, 154, 124],
    [192, 182, 164],
  ],
  hot: [
    [214, 202, 146],
    [204, 186, 126],
    [192, 166, 110],
    [176, 142, 98],
    [162, 124, 90],
    [148, 108, 84],
  ],
};

// 6 种矿产颜色（1石 2煤 3铁 4铜 5稀土 6混矿）
const MINERAL_COLORS = [
  null,
  [130, 134, 140], // 石
  [54, 56, 62], // 煤
  [164, 86, 68], // 铁
  [196, 128, 66], // 铜
  [170, 90, 210], // 稀土
  [214, 182, 72], // 混矿
];

function tileColor(slotData, climate, x, y, N) {
  const V = N + 1;
  const t = y * N + x;
  const s = slotData.surface[t];
  const w = s & 3;

  if (w === WATER_SEA) return [36, 98, 168];
  if (w === WATER_LAKE) return [56, 152, 206];
  if (w === WATER_RIVER) {
    return slotData.navigable[t] ? [48, 134, 218] : [76, 158, 224];
  }

  const h0 = slotData.h[y * V + x];
  const pal = PALETTES[climate] || PALETTES.temperate;
  const base = pal[Math.min(pal.length - 1, h0)];
  let r = base[0];
  let g = base[1];
  let b = base[2];

  const kind = tileShapeKind(slotData.h, V, x, y);
  if (kind === SHAPE_SADDLE) {
    r = 180;
    g = 60;
    b = 60;
  } else if (kind !== SHAPE_FLAT) {
    // 坡地做西北向光照微明暗，凸显等高线与立体感
    const dX = slotData.h[y * V + x + 1] - slotData.h[y * V + x];
    const dY = slotData.h[(y + 1) * V + x] - slotData.h[y * V + x];
    const shade = (dX + dY) * -14;
    r = Math.max(0, Math.min(255, r + shade));
    g = Math.max(0, Math.min(255, g + shade));
    b = Math.max(0, Math.min(255, b + shade));
  }

  // 森林着色（轻微颗粒感）
  if (s & 4) {
    const stipple = ((x ^ y) & 1) === 0 ? -24 : -14;
    r = Math.max(0, r + stipple - 10);
    g = Math.max(0, g + stipple + 4);
    b = Math.max(0, b + stipple - 8);
  }

  // 矿产点缀
  const m = (s >> 3) & 7;
  if (m > 0 && MINERAL_COLORS[m]) {
    const mc = MINERAL_COLORS[m];
    if (((x + y) & 1) === 0) {
      r = (r + mc[0] * 2) / 3 | 0;
      g = (g + mc[1] * 2) / 3 | 0;
      b = (b + mc[2] * 2) / 3 | 0;
    }
  }

  return [r, g, b];
}

function setPx(rgb, W, H, x, y, r, g, b) {
  if (x < 0 || x >= W || y < 0 || y >= H) return;
  const o = (y * W + x) * 3;
  rgb[o] = r;
  rgb[o + 1] = g;
  rgb[o + 2] = b;
}

function drawRectOutline(rgb, W, H, x0, y0, rw, rh, r, g, b, thickness = 2) {
  for (let t = 0; t < thickness; t++) {
    for (let x = x0 + t; x < x0 + rw - t; x++) {
      setPx(rgb, W, H, x, y0 + t, r, g, b);
      setPx(rgb, W, H, x, y0 + rh - 1 - t, r, g, b);
    }
    for (let y = y0 + t; y < y0 + rh - t; y++) {
      setPx(rgb, W, H, x0 + t, y, r, g, b);
      setPx(rgb, W, H, x0 + rw - 1 - t, y, r, g, b);
    }
  }
}

// 渲染单个 4×4 地区拼图（1024×1024 px）
function renderRegion(region, generatedMap, N, outPath) {
  const W = REGION_SIZE * N;
  const H = REGION_SIZE * N;
  const rgb = new Uint8Array(W * H * 3);

  for (const slot of region.slots) {
    const res = generatedMap.get(slot.id);
    if (!res) continue;
    const ox = slot.slotX * N;
    const oy = slot.slotY * N;

    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const [r, g, b] = tileColor(res.data, region.climate, x, y, N);
        setPx(rgb, W, H, ox + x, oy + y, r, g, b);
      }
    }

    // 绘制位置分隔细线（淡灰半透明感）与跨地区口岸金色标记
    for (let i = 0; i < N; i++) {
      if (slot.slotX > 0 && (i & 3) === 0) setPx(rgb, W, H, ox, oy + i, 220, 220, 220);
      if (slot.slotY > 0 && (i & 3) === 0) setPx(rgb, W, H, ox + i, oy, 220, 220, 220);
    }

    for (let si = 0; si < 4; si++) {
      const side = DIRS[si];
      const e = slot.edges[side];
      if (!e.isGateway) continue;
      for (let i = e.corridorStart; i <= e.corridorEnd; i++) {
        for (let d = 0; d < 4; d++) {
          const px = side === 'N' || side === 'S' ? ox + i : side === 'W' ? ox + d : ox + N - 1 - d;
          const py = side === 'W' || side === 'E' ? oy + i : side === 'N' ? oy + d : oy + N - 1 - d;
          setPx(rgb, W, H, px, py, 255, 210, 40);
        }
      }
    }
  }

  writePng(outPath, W, H, rgb);
}

// 渲染单个 256×256 位置 2× 放大细节图（512×512 px），标出桥位、6×6 水边平地、码头与可接地段
function renderCityZoom(slot, res, N, outPath) {
  const S = 2;
  const W = N * S;
  const H = N * S;
  const rgb = new Uint8Array(W * H * 3);

  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const [r, g, b] = tileColor(res.data, slot.climate, x, y, N);
      for (let dy = 0; dy < S; dy++) {
        for (let dx = 0; dx < S; dx++) {
          setPx(rgb, W, H, x * S + dx, y * S + dy, r, g, b);
        }
      }
    }
  }

  // 1) 标出四边 edge_buildable 可建走廊（亮绿色条）
  for (let si = 0; si < 4; si++) {
    const side = DIRS[si];
    for (let i = 0; i < N; i++) {
      if (!getEdgeBit(res.data.edgeBuildable, si, i)) continue;
      for (let d = 0; d < 3; d++) {
        const px = side === 'N' || side === 'S' ? i * S : side === 'W' ? d : W - 1 - d;
        const py = side === 'W' || side === 'E' ? i * S : side === 'N' ? d : H - 1 - d;
        setPx(rgb, W, H, px, py, 50, 235, 90);
        setPx(rgb, W, H, px + (side === 'N' || side === 'S' ? 1 : 0), py + (side === 'W' || side === 'E' ? 1 : 0), 50, 235, 90);
      }
    }
  }

  // 2) 标出采样到的平地可架桥点（明黄色十字）
  const axes = [
    [1, 0],
    [0, 1],
    [1, 1],
    [1, -1],
  ];
  for (const [bx, by, axis, span] of res.report.samples.bridgeSites) {
    const [dx, dy] = axes[axis] || [1, 0];
    const half = (span + 1) >> 1;
    for (let k = -half; k <= half; k++) {
      const px = (bx + dx * k) * S;
      const py = (by + dy * k) * S;
      setPx(rgb, W, H, px, py, 255, 240, 40);
      setPx(rgb, W, H, px + 1, py, 255, 240, 40);
      setPx(rgb, W, H, px, py + 1, 255, 240, 40);
      setPx(rgb, W, H, px + 1, py + 1, 255, 240, 40);
    }
  }

  // 3) 标出 6×6 水边平地（洋红色框）、10 级气候奖励平地（橙色框）、码头/国际港（青色框）
  const drawPad = (pad, r, g, b) => {
    if (!pad) return;
    drawRectOutline(rgb, W, H, pad.x * S, pad.y * S, pad.w * S, pad.d * S, r, g, b, 2);
  };
  drawPad(res.report.samples.waterfront6x6, 245, 50, 210);
  drawPad(res.report.samples.climateReward, 255, 140, 20);
  drawPad(res.report.samples.riverPort3x2, 40, 245, 245);
  drawPad(res.report.samples.seaPort4x4, 0, 255, 255);

  writePng(outPath, W, H, rgb);
}

function parseArgs(argv) {
  const out = { seed: 42, ...DEFAULT_PARAMS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--seed') out.seed = Number(argv[++i]);
    else if (a === '--levels') out.heightLevels = Number(argv[++i]);
    else if (a === '--slope-run') out.slopeRun = Number(argv[++i]);
    else if (a === '--river-width') out.riverWidth = Number(argv[++i]);
    else if (a === '--bridge-span') out.maxBridgeSpan = Number(argv[++i]);
  }
  if (!argv.includes('--bridge-span')) out.maxBridgeSpan = out.riverWidth + 2;
  return out;
}

function main() {
  const params = parseArgs(process.argv.slice(2));
  const country = createCountry(params.seed, { N: params.N });
  const generatedMap = new Map();

  for (const slot of country.slots) {
    generatedMap.set(slot.id, generateSlot(country, slot, params));
  }

  const files = [];
  // 为 3 个气候带各输出一张 4×4 地区拼图（1024×1024）
  for (const climate of ['cold', 'temperate', 'hot']) {
    const reg = country.regions.find((r) => r.climate === climate);
    if (!reg) continue;
    const fp = join(OUT_DIR, `region-${climate}.png`);
    renderRegion(reg, generatedMap, params.N, fp);
    files.push(fp);
  }

  // 为 4 类位置（沿海、口岸、汇合处、内陆）各挑 1 座城输出 512×512 细节图
  const picks = [
    ['coastal', country.slots.find((s) => s.coastal)],
    ['gateway', country.slots.find((s) => s.gateway && !s.coastal)],
    ['confluence', country.slots.find((s) => s.confluence)],
    ['inland', country.slots.find((s) => s.inland)],
  ];
  for (const [label, slot] of picks) {
    if (!slot) continue;
    const fp = join(OUT_DIR, `city-${label}.png`);
    renderCityZoom(slot, generatedMap.get(slot.id), params.N, fp);
    files.push(fp);
  }

  console.log(`Rendered ${files.length} PNG files to ${OUT_DIR}:`);
  for (const f of files) console.log(`  - ${f}`);
}

main();
