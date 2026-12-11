/**
 * ADR-0010 256×256 分块渲染器与 4 场景自动帧率测量（C1）。
 *
 * 严格落实 ADR-0010 全部 5 条要求：
 * 1. 16×16 格分块（256 块），每块一个静态 ParticleContainer，视野外整块不画；
 * 2. 拉远低于缩放阈值（zoom < 0.22）时自动切为预画的分块图（2048×2048 单张 RenderTexture 图集，
 *    256 块每块 128×128，仅占 16 MB 显存、鸟瞰全图仅 1 次 draw call），车与小装饰不画；
 * 3. 画面移动小车上限 100 辆，仅游戏视角绘制；
 * 4. 图集单张 1024×1024（≤ 4096×4096）；
 * 5. 按 1 万栋楼满城验收，并额外测试空城满地形（对应 #28 验收项）。
 */

import {
  Container,
  Matrix,
  Particle,
  ParticleContainer,
  Rectangle,
  RenderTexture,
  Sprite,
  Texture,
} from 'pixi.js';
import type { Application } from 'pixi.js';
import {
  CHUNK_SIZE,
  MAP_SIZE,
  WATER_NONE,
  WATER_SEA,
  decodeSurfaceWater,
  isSurfaceForest,
} from '@city-link/terrain';
import { createProbeAtlas, ISO_ELEV_STEP, ISO_TILE_H, ISO_TILE_W } from './atlas';
import type { ProbeAtlas } from './atlas';
import type { FullCityFixture } from './city-fixture';
import { ZONE_COUNT, ZONE_GRID } from './city-fixture';
import type { ProbeEnv } from './env-types';
import { round2, summarizeSamples } from './prng';
import type { SampleSummary } from './prng';

const BAKE_ATLAS_SIZE = 2048;
const BAKE_CELL_SIZE = 128; // 16×16 块恰好装入 2048×2048
const BAKE_ZOOM_THRESHOLD = 0.22;
const CAR_COUNT = 100;

interface ChunkRecord {
  cx: number;
  cy: number;
  /** 仅含地形+道路的静态粒子容器（用于 S4 空城满地形）。 */
  terrainContainer: ParticleContainer;
  /** 含地形+道路+建筑的静态粒子容器（用于 S1/S2 满城）。 */
  fullContainer: ParticleContainer;
  /** 世界空间包围盒，用于视锥裁剪。 */
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  particleCountFull: number;
  particleCountTerrain: number;
}

interface CarAgent {
  particle: Particle;
  gridRow: number;
  pos: number;
  speed: number;
  dir: 0 | 1;
}

export interface RenderScenarioResult {
  name: string;
  label: string;
  zoom: number;
  mode: 'chunk-particles' | 'baked-atlas';
  includeBuildings: boolean;
  durationMs: number;
  frames: number;
  p50Fps: number;
  p95Fps: number;
  min1sFps: number;
  frameMs: SampleSummary;
  avgVisibleChunks: number;
  avgVisibleParticles: number;
}

export interface RenderBenchmarkReport {
  atlasSizePx: number;
  bakedAtlasSizePx: number;
  bakedCellPx: number;
  estimatedVramMb: number;
  chunkCount: number;
  totalBuildings: number;
  totalFullParticles: number;
  sceneBuildMs: number;
  bake256ChunksMs: number;
  bakePerChunkAvgMs: number;
  bakeZoomThreshold: number;
  memoryWarnings: number[];
  jsHeapAfterMb: number | null;
  scenarios: RenderScenarioResult[];
}

function tileToWorldX(tx: number, ty: number): number {
  return (tx - ty) * (ISO_TILE_W / 2);
}

function tileToWorldY(tx: number, ty: number, elev: number): number {
  return (tx + ty) * (ISO_TILE_H / 2) - elev * ISO_ELEV_STEP;
}

export class City256Renderer {
  readonly root = new Container();
  private readonly world = new Container();
  private readonly chunkLayer = new Container();
  private readonly bakedLayer = new Container();
  private readonly carLayer: ParticleContainer;
  private readonly atlas: ProbeAtlas;
  private readonly chunks: ChunkRecord[] = [];
  private readonly bakedRt: RenderTexture;
  private readonly bakedSprites: Sprite[] = [];
  private readonly cars: CarAgent[] = [];

  readonly sceneBuildMs: number;
  readonly bake256ChunksMs: number;
  readonly totalFullParticles: number;

  private zoom = 0.55;
  private camX = 0;
  private camY = (MAP_SIZE * ISO_TILE_H) / 2;
  private showBuildings = true;
  private lastVisibleChunks = 0;
  private lastVisibleParticles = 0;

  constructor(
    private readonly app: Application,
    private readonly env: ProbeEnv,
    fixture: FullCityFixture,
  ) {
    const tBuild0 = env.nowMs();
    this.atlas = createProbeAtlas(env);
    this.root.addChild(this.world);
    this.world.addChild(this.chunkLayer);
    this.world.addChild(this.bakedLayer);

    // 按块索引 1 万栋楼，便于按等距前后顺序与地面一起写入每块静态 ParticleContainer
    const buildingsByChunk: number[][] = Array.from({ length: ZONE_COUNT }, () => []);
    for (let i = 0; i < fixture.buildings.count; i++) {
      const z = fixture.buildings.zoneId[i]!;
      buildingsByChunk[z]!.push(i);
    }

    const staticProps = {
      vertex: false,
      position: false,
      rotation: false,
      uvs: false,
      color: false,
    };

    let totalParticles = 0;
    const heights = fixture.terrain.heights;
    const surface = fixture.terrain.surface;

    for (let cy = 0; cy < ZONE_GRID; cy++) {
      for (let cx = 0; cx < ZONE_GRID; cx++) {
        const chunkIdx = cy * ZONE_GRID + cx;
        const x0 = cx * CHUNK_SIZE;
        const y0 = cy * CHUNK_SIZE;

        // 建立本块楼坐标查找表（16×16）
        const localBld = new Int32Array(CHUNK_SIZE * CHUNK_SIZE).fill(-1);
        for (const bi of buildingsByChunk[chunkIdx]!) {
          const lx = fixture.buildings.anchorX[bi]! - x0;
          const ly = fixture.buildings.anchorY[bi]! - y0;
          if (lx >= 0 && lx < CHUNK_SIZE && ly >= 0 && ly < CHUNK_SIZE) {
            localBld[ly * CHUNK_SIZE + lx] = bi;
          }
        }

        const terrainParticles: Particle[] = [];
        const fullParticles: Particle[] = [];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;

        for (let ly = 0; ly < CHUNK_SIZE; ly++) {
          const ty = y0 + ly;
          for (let lx = 0; lx < CHUNK_SIZE; lx++) {
            const tx = x0 + lx;
            const tileIdx = ty * MAP_SIZE + tx;
            const elev = heights[tileIdx] ?? 0;
            const surf = surface[tileIdx] ?? 0;
            const water = decodeSurfaceWater(surf);

            let texIdx = Math.min(4, elev);
            if (water === WATER_SEA) {
              texIdx = 7;
            } else if (water !== WATER_NONE) {
              texIdx = 6;
            } else if (tx % 4 === 2 || ty % 4 === 2) {
              texIdx = tx === 66 || ty === 66 || tx === 194 || ty === 194 ? 9 : 8;
            } else if (isSurfaceForest(surf)) {
              texIdx = 5;
            }

            const wx = tileToWorldX(tx, ty);
            const wy = tileToWorldY(tx, ty, water !== WATER_NONE ? 0 : elev);
            const tTex = this.atlas.tiles[texIdx]!;
            const px = wx - 24;
            const py = wy - 8;

            terrainParticles.push(new Particle({ texture: tTex, x: px, y: py }));
            fullParticles.push(new Particle({ texture: tTex, x: px, y: py }));

            if (px < minX) minX = px;
            if (px + 48 > maxX) maxX = px + 48;
            if (py - 84 < minY) minY = py - 84;
            if (py + 48 > maxY) maxY = py + 48;

            const bi = localBld[ly * CHUNK_SIZE + lx]!;
            if (bi >= 0) {
              const style = fixture.buildings.styleVariant[bi]!;
              const bTex = this.atlas.buildings[style]!;
              fullParticles.push(new Particle({ texture: bTex, x: wx - 32, y: wy - 74 }));
            }
          }
        }

        const terrainContainer = new ParticleContainer({
          texture: this.atlas.tiles[0],
          dynamicProperties: staticProps,
          particles: terrainParticles,
        });
        const fullContainer = new ParticleContainer({
          texture: this.atlas.tiles[0],
          dynamicProperties: staticProps,
          particles: fullParticles,
        });
        terrainContainer.update();
        fullContainer.update();
        terrainContainer.visible = false;
        fullContainer.visible = false;
        this.chunkLayer.addChild(terrainContainer);
        this.chunkLayer.addChild(fullContainer);

        totalParticles += fullParticles.length;
        this.chunks.push({
          cx,
          cy,
          terrainContainer,
          fullContainer,
          minX,
          maxX,
          minY,
          maxY,
          particleCountFull: fullParticles.length,
          particleCountTerrain: terrainParticles.length,
        });
      }
    }

    // 移动小车层（最多 100 辆，ADR-0010 第 3 条）
    const carParticles: Particle[] = [];
    for (let i = 0; i < CAR_COUNT; i++) {
      const p = new Particle({
        texture: this.atlas.cars[i & 3]!,
        x: 0,
        y: 0,
      });
      carParticles.push(p);
      this.cars.push({
        particle: p,
        gridRow: 2 + ((i * 3) % 60) * 4,
        pos: (i * 11) % MAP_SIZE,
        speed: 0.14 + (i % 5) * 0.04,
        dir: (i & 1) as 0 | 1,
      });
    }
    this.carLayer = new ParticleContainer({
      texture: this.atlas.cars[0],
      dynamicProperties: {
        vertex: false,
        position: true,
        rotation: false,
        uvs: false,
        color: false,
      },
      particles: carParticles,
    });
    this.carLayer.update();
    this.world.addChild(this.carLayer);

    this.totalFullParticles = totalParticles;
    this.sceneBuildMs = round2(env.nowMs() - tBuild0);

    // 预烘焙 256 块分块图到 1 张 2048×2048 RenderTexture（每块 128×128，共 16 MB 显存）
    const tBake0 = env.nowMs();
    this.bakedRt = RenderTexture.create({
      width: BAKE_ATLAS_SIZE,
      height: BAKE_ATLAS_SIZE,
      resolution: 1,
      antialias: false,
    });
    this.bakeAllChunks();
    this.bake256ChunksMs = round2(env.nowMs() - tBake0);
    this.bakedLayer.visible = false;
  }

  private bakeAllChunks(): void {
    // 一次性清空 2048×2048 图集并把 256 块逐块渲染到对应 128×128 单元格
    const empty = new Container();
    this.app.renderer.render({ container: empty, target: this.bakedRt, clear: true });
    empty.destroy();

    const m = new Matrix();
    for (let i = 0; i < this.chunks.length; i++) {
      const ch = this.chunks[i]!;
      const cellX = ch.cx * BAKE_CELL_SIZE;
      const cellY = ch.cy * BAKE_CELL_SIZE;
      const w = ch.maxX - ch.minX;
      const h = ch.maxY - ch.minY;
      const sx = BAKE_CELL_SIZE / w;
      const sy = BAKE_CELL_SIZE / h;

      ch.fullContainer.visible = true;
      m.identity();
      m.translate(-ch.minX, -ch.minY);
      m.scale(sx, sy);
      m.translate(cellX, cellY);
      this.app.renderer.render({
        container: ch.fullContainer,
        target: this.bakedRt,
        clear: false,
        transform: m,
      });
      ch.fullContainer.visible = false;

      const subTex = new Texture({
        source: this.bakedRt.source,
        frame: new Rectangle(cellX, cellY, BAKE_CELL_SIZE, BAKE_CELL_SIZE),
      });
      const sprite = new Sprite(subTex);
      sprite.x = ch.minX;
      sprite.y = ch.minY;
      sprite.width = w;
      sprite.height = h;
      this.bakedLayer.addChild(sprite);
      this.bakedSprites.push(sprite);
    }
  }

  setCamera(camX: number, camY: number, zoom: number, showBuildings: boolean): void {
    this.camX = camX;
    this.camY = camY;
    this.zoom = zoom;
    this.showBuildings = showBuildings;
    this.applyVisibility();
  }

  updateCars(dtFrames: number): void {
    if (!this.carLayer.visible) return;
    for (let i = 0; i < this.cars.length; i++) {
      const car = this.cars[i]!;
      car.pos = (car.pos + car.speed * dtFrames) % MAP_SIZE;
      const tx = car.dir === 0 ? car.pos : car.gridRow;
      const ty = car.dir === 0 ? car.gridRow : car.pos;
      car.particle.x = tileToWorldX(tx, ty) - 8;
      car.particle.y = tileToWorldY(tx, ty, 1) - 6;
    }
    this.carLayer.update();
  }

  private applyVisibility(): void {
    const vp = this.env.viewport();
    this.world.scale.set(this.zoom);
    this.world.x = vp.width * 0.5 - this.camX * this.zoom;
    this.world.y = vp.height * 0.5 - this.camY * this.zoom;

    const pad = 64;
    const viewMinX = this.camX - (vp.width * 0.5) / this.zoom - pad;
    const viewMaxX = this.camX + (vp.width * 0.5) / this.zoom + pad;
    const viewMinY = this.camY - (vp.height * 0.5) / this.zoom - pad;
    const viewMaxY = this.camY + (vp.height * 0.5) / this.zoom + pad;

    const useBaked = this.showBuildings && this.zoom < BAKE_ZOOM_THRESHOLD;
    this.bakedLayer.visible = useBaked;
    this.chunkLayer.visible = !useBaked;
    this.carLayer.visible = this.showBuildings && this.zoom >= 0.35;

    let visibleChunks = 0;
    let visibleParticles = 0;

    if (useBaked) {
      for (let i = 0; i < this.chunks.length; i++) {
        const ch = this.chunks[i]!;
        const hit =
          ch.maxX >= viewMinX &&
          ch.minX <= viewMaxX &&
          ch.maxY >= viewMinY &&
          ch.minY <= viewMaxY;
        this.bakedSprites[i]!.visible = hit;
        if (hit) {
          visibleChunks++;
          visibleParticles++;
        }
      }
    } else {
      for (let i = 0; i < this.chunks.length; i++) {
        const ch = this.chunks[i]!;
        const hit =
          ch.maxX >= viewMinX &&
          ch.minX <= viewMaxX &&
          ch.maxY >= viewMinY &&
          ch.minY <= viewMaxY;
        ch.fullContainer.visible = hit && this.showBuildings;
        ch.terrainContainer.visible = hit && !this.showBuildings;
        if (hit) {
          visibleChunks++;
          visibleParticles += this.showBuildings
            ? ch.particleCountFull
            : ch.particleCountTerrain;
        }
      }
      if (this.carLayer.visible) {
        visibleParticles += CAR_COUNT;
      }
    }

    this.lastVisibleChunks = visibleChunks;
    this.lastVisibleParticles = visibleParticles;
  }

  getStats(): { visibleChunks: number; visibleParticles: number } {
    return {
      visibleChunks: this.lastVisibleChunks,
      visibleParticles: this.lastVisibleParticles,
    };
  }

  destroy(): void {
    for (const s of this.bakedSprites) {
      s.texture.destroy(false);
    }
    this.bakedRt.destroy(true);
    this.atlas.destroy();
    this.root.destroy({ children: true });
  }
}

/** 依次自动运行 4 个 5 秒持续拖动画面的渲染场景并返回帧率报告。 */
export async function runRenderBenchmarkSuite(
  app: Application,
  env: ProbeEnv,
  renderer: City256Renderer,
  onProgress: (text: string) => void,
  durationPerScenarioMs = 5_000,
): Promise<RenderBenchmarkReport> {
  const memoryWarnings: number[] = [];
  const offMem = env.onMemoryWarning((level) => {
    memoryWarnings.push(level);
  });

  const centerY = (MAP_SIZE * ISO_TILE_H) / 2;
  const defs = [
    {
      name: 'S1_game_view',
      label: '游戏视角（1万楼 + 100车）',
      zoom: 0.55,
      includeBuildings: true,
      panRadiusX: 900,
      panRadiusY: 450,
    },
    {
      name: 'S2_mid_zoom',
      label: '中景缩放（分块切换前）',
      zoom: 0.25,
      includeBuildings: true,
      panRadiusX: 1100,
      panRadiusY: 550,
    },
    {
      name: 'S3_birdseye_baked',
      label: '鸟瞰全图（256块预画图集）',
      zoom: 0.085,
      includeBuildings: true,
      panRadiusX: 400,
      panRadiusY: 220,
    },
    {
      name: 'S4_empty_terrain',
      label: '空城满地形（#28 验收项）',
      zoom: 0.55,
      includeBuildings: false,
      panRadiusX: 900,
      panRadiusY: 450,
    },
  ] as const;

  const scenarios: RenderScenarioResult[] = [];

  const runOne = (def: (typeof defs)[number]): Promise<RenderScenarioResult> =>
    new Promise((resolve) => {
      onProgress(`渲染测试：${def.label}（${Math.round(durationPerScenarioMs / 1000)}s）...`);
      const frameTimes: number[] = [];
      const fpsPerSecond: number[] = [];
      let visibleChunkSum = 0;
      let visibleParticleSum = 0;

      // 预热 4 帧避免首帧切换毛刺影响统计
      let warmup = 4;
      let startMs = 0;
      let lastMs = 0;
      let secBucketStart = 0;
      let secBucketFrames = 0;

      const tick = () => {
        const now = env.nowMs();
        if (warmup > 0) {
          warmup--;
          renderer.setCamera(0, centerY, def.zoom, def.includeBuildings);
          renderer.updateCars(1);
          if (warmup === 0) {
            startMs = now;
            lastMs = now;
            secBucketStart = now;
            secBucketFrames = 0;
          }
          return;
        }

        const dt = Math.max(0.1, now - lastMs);
        lastMs = now;
        frameTimes.push(dt);
        secBucketFrames++;
        if (now - secBucketStart >= 1_000) {
          const secFps = (secBucketFrames * 1_000) / (now - secBucketStart);
          fpsPerSecond.push(secFps);
          secBucketStart = now;
          secBucketFrames = 0;
        }

        const elapsed = now - startMs;
        const angle = (elapsed / 1_000) * 1.1;
        const cx = Math.cos(angle) * def.panRadiusX;
        const cy = centerY + Math.sin(angle * 0.8) * def.panRadiusY;
        renderer.setCamera(cx, cy, def.zoom, def.includeBuildings);
        renderer.updateCars(dt / 16.667);

        const st = renderer.getStats();
        visibleChunkSum += st.visibleChunks;
        visibleParticleSum += st.visibleParticles;

        if (elapsed >= durationPerScenarioMs) {
          app.ticker.remove(tick);
          if (secBucketFrames > 0 && now - secBucketStart >= 300) {
            fpsPerSecond.push((secBucketFrames * 1_000) / (now - secBucketStart));
          }
          const summary = summarizeSamples(frameTimes);
          const p50Fps = summary.p50 > 0 ? round2(1_000 / summary.p50) : 0;
          const p95Fps = summary.p95 > 0 ? round2(1_000 / summary.p95) : 0;
          const min1sFps =
            fpsPerSecond.length > 0 ? round2(Math.min(...fpsPerSecond)) : p95Fps;

          resolve({
            name: def.name,
            label: def.label,
            zoom: def.zoom,
            mode: def.includeBuildings && def.zoom < BAKE_ZOOM_THRESHOLD
              ? 'baked-atlas'
              : 'chunk-particles',
            includeBuildings: def.includeBuildings,
            durationMs: round2(elapsed),
            frames: frameTimes.length,
            p50Fps,
            p95Fps,
            min1sFps,
            frameMs: summary,
            avgVisibleChunks: round2(visibleChunkSum / Math.max(1, frameTimes.length)),
            avgVisibleParticles: Math.round(visibleParticleSum / Math.max(1, frameTimes.length)),
          });
        }
      };

      app.ticker.add(tick);
    });

  for (const def of defs) {
    scenarios.push(await runOne(def));
  }

  offMem();

  // 估算显存：1024×1024 图集（4 MB） + 2048×2048 分块烘焙图集（16 MB） + 256 块静态顶点缓冲（约 8 MB）
  const atlasMb = (1024 * 1024 * 4) / (1024 * 1024);
  const bakedMb = (BAKE_ATLAS_SIZE * BAKE_ATLAS_SIZE * 4) / (1024 * 1024);
  const vboMb = (renderer.totalFullParticles * 4 * 24) / (1024 * 1024);

  return {
    atlasSizePx: 1024,
    bakedAtlasSizePx: BAKE_ATLAS_SIZE,
    bakedCellPx: BAKE_CELL_SIZE,
    estimatedVramMb: round2(atlasMb + bakedMb + vboMb),
    chunkCount: ZONE_COUNT,
    totalBuildings: 10_000,
    totalFullParticles: renderer.totalFullParticles,
    sceneBuildMs: renderer.sceneBuildMs,
    bake256ChunksMs: renderer.bake256ChunksMs,
    bakePerChunkAvgMs: round2(renderer.bake256ChunksMs / ZONE_COUNT),
    bakeZoomThreshold: BAKE_ZOOM_THRESHOLD,
    memoryWarnings,
    jsHeapAfterMb: env.getJsHeapMb(),
    scenarios,
  };
}
