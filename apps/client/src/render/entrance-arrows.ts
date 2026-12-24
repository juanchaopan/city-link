/** 交通视图里楼的出入口箭头（F1）：平铺在占地上的淡色粗箭头，指向这栋楼的车进出的那条路。 */

import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type {
  ReadonlyBuildingRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { chunkIndexOfBuilding, computeBuildingFootprintQuad } from './building-draw';
import { computeVisibleChunks } from './chunk-atlas';
import { TILE_H, TILE_W, type WorldBounds } from './map-camera';
import { tileCoordOf } from './path-geometry';

const ARROW_COLOR = { fill: 0xffffff, outline: 0x1b2b3a } as const;
const ARROW_ALPHA = 0.92;
const OUTLINE_WIDTH = 1.4;
/** 箭头的尖离占地的边多少格。 */
const TIP_GAP_TILES = 0.1;
/** 再大的楼，箭头也只按这么多格的楼画。 */
const MAX_SIZE_TILES = 4;
/**
 * 箭头的轮廓：从尖往后退多少、往旁边偏多少，都按楼的短边算。
 *
 * 平铺在斜视的地面上，光一个三角形会被压歪，尾边的角看着更像尖；带一截箭杆才看得出朝哪边。
 */
const ARROW_OUTLINE: readonly (readonly [back: number, aside: number])[] = [
  [0, 0],
  [0.36, 0.34],
  [0.36, 0.15],
  [0.74, 0.15],
  [0.74, -0.15],
  [0.36, -0.15],
  [0.36, -0.34],
];
/** 楼按锚点归到分块里，会伸到旁边的分块；视野外扩半个分块，伸进来的楼就不会漏。 */
const VIEW_MARGIN_CHUNKS = 0.5;
/** 只画被点的楼时，它在图形表里的键；分块的键都不小于 0。 */
const SELECTED_KEY = -1;

type Footprint = Pick<ReadonlyBuildingRenderItem, 'anchorX' | 'anchorY' | 'width' | 'depth'>;
type BuildingGroups = ReadonlyMap<number, readonly ReadonlyBuildingRenderItem[]>;

/** 一格在占地的哪一边：-1 在前面，1 在后面，0 在占地的范围里。 */
function sideOf(at: number, start: number, size: number): number {
  if (at < start) return -1;
  return at >= start + size ? 1 : 0;
}

/** 箭头各个顶点的世界坐标，从尖开始，按 x、y 排成一列；`doorTile` 是紧贴占地的路面格。 */
export function computeEntranceArrow(
  terrain: TerrainData,
  footprint: Footprint,
  doorTile: number,
): number[] {
  const { anchorX, anchorY, width, depth } = footprint;
  const door = tileCoordOf(doorTile);
  const dirX = sideOf(door.x, anchorX, width);
  const dirY = sideOf(door.y, anchorY, depth);
  const size = Math.min(width, depth, MAX_SIZE_TILES);
  const tip = (dirX === 0 ? depth : width) / 2 - TIP_GAP_TILES;
  const { centerX, centerY } = computeBuildingFootprintQuad(terrain, footprint);
  return ARROW_OUTLINE.flatMap(([back, aside]) => {
    const along = tip - back * size;
    const across = aside * size;
    const x = dirX * along - dirY * across;
    const y = dirY * along + dirX * across;
    return [centerX + (x - y) * (TILE_W / 2), centerY + (x + y) * (TILE_H / 2)];
  });
}

/** 按分块归类；农田不是楼，没有出入口箭头。 */
function groupByChunk(buildings: readonly ReadonlyBuildingRenderItem[]): BuildingGroups {
  const groups = new Map<number, ReadonlyBuildingRenderItem[]>();
  for (const building of buildings) {
    if (building.type === 'agricultural') continue;
    const chunk = chunkIndexOfBuilding(building);
    const group = groups.get(chunk);
    if (group) group.push(building);
    else groups.set(chunk, [building]);
  }
  return groups;
}

/** 一批画在同一个图形里的箭头。 */
class ArrowBatch {
  readonly graphics = new Graphics();
  private source: readonly ReadonlyBuildingRenderItem[] | null = null;
  private arrows: readonly (readonly number[])[] = [];

  get count(): number {
    return this.arrows.length;
  }

  /** 换成这一批楼；还是同一批，或者算出来的箭头一样时，不重画。 */
  show(
    buildings: readonly ReadonlyBuildingRenderItem[],
    locate: (building: ReadonlyBuildingRenderItem) => number[] | null,
  ): void {
    this.graphics.visible = true;
    if (this.source === buildings) return;
    this.source = buildings;
    const arrows = buildings.flatMap((building) => {
      const arrow = locate(building);
      return arrow ? [arrow] : [];
    });
    const isSame =
      arrows.length === this.arrows.length &&
      arrows.every((arrow, i) => arrow.every((value, k) => value === this.arrows[i]?.[k]));
    if (isSame) return;
    this.arrows = arrows;
    this.redraw();
  }

  private redraw(): void {
    const g = this.graphics.clear();
    if (this.arrows.length === 0) return;
    for (const arrow of this.arrows) g.poly([...arrow]);
    g.fill({ color: ARROW_COLOR.fill }).stroke({
      color: ARROW_COLOR.outline,
      width: OUTLINE_WIDTH,
      join: 'round',
    });
  }
}

/**
 * 出入口箭头的图层。
 *
 * 每个 16×16 分块合成一个图形，移动镜头时只补画新露出来的分块；离开交通视图就全部销毁。
 */
export class EntranceArrows {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly batches = new Map<number, ArrowBatch>();
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private groupedFrom: readonly unknown[] = [];
  private buildingsByChunk: BuildingGroups = new Map();
  /** 被点的那栋楼，最多一项；没有点楼，或者点的是农田时为空。 */
  private selected: readonly ReadonlyBuildingRenderItem[] = [];
  private selectedId: number | null = null;
  private bounds: WorldBounds | null = null;
  private showsAll = false;
  private isOpen = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.view.label = 'city-entrance-arrows';
    this.view.alpha = ARROW_ALPHA;
  }

  /** 画出来的箭头数；按分块算，包括视野边上只露出一部分的分块。 */
  get arrowCount(): number {
    let count = 0;
    for (const batch of this.batches.values()) if (batch.graphics.visible) count += batch.count;
    return count;
  }

  /** 进入或离开交通视图。 */
  setOpen(isOpen: boolean): void {
    if (this.isOpen === isOpen) return;
    this.isOpen = isOpen;
    this.refresh();
  }

  setSnapshot(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    this.snapshot = snapshot;
    this.refresh();
  }

  /** 视野变化；`showsAll` 时画视野里的每一栋，否则只画被点的那栋。 */
  setView(bounds: WorldBounds, showsAll: boolean): void {
    this.bounds = bounds;
    this.showsAll = showsAll;
    this.refresh();
  }

  setSelectedBuilding(buildingId: number | null): void {
    if (this.selectedId === buildingId) return;
    this.selectedId = buildingId;
    this.selected = this.findSelected();
    this.refresh();
  }

  destroy(): void {
    this.batches.clear();
    this.view.destroy({ children: true });
  }

  private refresh(): void {
    const { snapshot } = this;
    if (!this.isOpen || !snapshot) {
      this.clear();
      return;
    }
    this.regroup(snapshot);
    for (const { graphics } of this.batches.values()) graphics.visible = false;
    const locate = (building: ReadonlyBuildingRenderItem): number[] | null => {
      const doorTile = snapshot.transport.findBuildingDoorTile(building.id);
      return doorTile === undefined ? null : computeEntranceArrow(this.terrain, building, doorTile);
    };
    for (const [key, buildings] of this.listShownGroups()) {
      this.openBatch(key).show(buildings, locate);
    }
  }

  /** 楼或路换了新的一份时重新归类，归出来的都是新数组，各批箭头据此重算。 */
  private regroup({ buildings, transport }: ReadonlyRoadRenderSnapshot): void {
    const sources = [buildings, transport.lists.roads];
    if (sources.every((source, i) => source === this.groupedFrom[i])) return;
    this.groupedFrom = sources;
    this.buildingsByChunk = groupByChunk(buildings);
    this.selected = this.findSelected();
  }

  private findSelected(): readonly ReadonlyBuildingRenderItem[] {
    if (this.selectedId === null) return [];
    for (const group of this.buildingsByChunk.values()) {
      const building = group.find(({ id }) => id === this.selectedId);
      if (building) return [building];
    }
    return [];
  }

  private listShownGroups(): (readonly [number, readonly ReadonlyBuildingRenderItem[]])[] {
    if (!this.showsAll) return this.selected.length > 0 ? [[SELECTED_KEY, this.selected]] : [];
    if (!this.bounds) return [];
    return computeVisibleChunks(this.bounds, VIEW_MARGIN_CHUNKS).flatMap(({ index }) => {
      const group = this.buildingsByChunk.get(index);
      return group ? [[index, group] as const] : [];
    });
  }

  private openBatch(key: number): ArrowBatch {
    const existing = this.batches.get(key);
    if (existing) return existing;
    const batch = new ArrowBatch();
    this.batches.set(key, batch);
    this.view.addChild(batch.graphics);
    return batch;
  }

  private clear(): void {
    this.batches.clear();
    for (const child of this.view.removeChildren()) child.destroy();
  }
}
