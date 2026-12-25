/** 按 16×16 分块画楼、设施和街边的灯杆，同一块里从远到近画，前面的盖住后面的。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { Container, Graphics } from 'pixi.js';
import type {
  ReadonlyBuildingRenderItem,
  ReadonlyFacilityRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import { chunkIndexOfBuilding, drawDetailedBuilding } from './building-draw';
import type { ChunkCoord } from './chunk-atlas';
import { ChunkedGraphics } from './chunked-graphics';
import {
  chunkIndexOfFacility,
  drawDetailedFacility,
  isBuildingLayerFacility,
} from './facility-draw';
import { drawStation, isStationFacility } from './station-draw';

/** 立在街边、可能被楼挡住也可能挡住楼的东西；位置以格为单位，格子的中心是整数。 */
export interface StreetProp {
  readonly x: number;
  readonly y: number;
  draw(g: Graphics): void;
}

export interface StreetPropSource {
  /** 画出来不会变样时返回同一个数组，那一块就不用重画。 */
  listProps(chunkIdx: number): readonly StreetProp[];
}

/** 占地：左上角的格子和往东、往南各几格。 */
interface Footprint {
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
}

type ChunkDrawEntry =
  | { readonly kind: 'building'; readonly item: ReadonlyBuildingRenderItem }
  | { readonly kind: 'facility'; readonly item: ReadonlyFacilityRenderItem };

/** 楼和设施的索引。 */
export interface BuildingIndex {
  readonly byChunk: ReadonlyMap<number, readonly ChunkDrawEntry[]>;
  readonly byId: ReadonlyMap<number, ReadonlyBuildingRenderItem>;
  /** 正在施工、搬空或改建的楼。 */
  readonly nonActive: readonly ReadonlyBuildingRenderItem[];
  readonly facilityCount: number;
}

const NO_PROPS: readonly StreetProp[] = [];

const compareDepth = ({ item: a }: ChunkDrawEntry, { item: b }: ChunkDrawEntry): number =>
  a.anchorX + a.anchorY - b.anchorX - b.anchorY || a.id - b.id;

export function indexBuildings(snapshot: ReadonlyRoadRenderSnapshot | null): BuildingIndex {
  const byChunk = new Map<number, ChunkDrawEntry[]>();
  const push = (chunkIdx: number, entry: ChunkDrawEntry): void => {
    const list = byChunk.get(chunkIdx);
    if (list) list.push(entry);
    else byChunk.set(chunkIdx, [entry]);
  };
  const buildings = snapshot?.buildings ?? [];
  const facilities = (snapshot?.facilities ?? []).filter(isBuildingLayerFacility);
  for (const item of buildings) push(chunkIndexOfBuilding(item), { kind: 'building', item });
  for (const item of facilities) push(chunkIndexOfFacility(item), { kind: 'facility', item });
  for (const list of byChunk.values()) list.sort(compareDepth);
  return {
    byChunk,
    byId: new Map(buildings.map((item) => [item.id, item])),
    nonActive: buildings.filter(({ status }) => status !== 'active'),
    facilityCount: facilities.length,
  };
}

/** 楼挡不挡得住它：在楼的东边或南边的都在楼前面。 */
function isBehind({ x, y }: StreetProp, { anchorX, anchorY, width, depth }: Footprint): boolean {
  return x < anchorX + width - 0.5 && y < anchorY + depth - 0.5;
}

/** 画一座设施；车站没完工时和其他设施一样画工地底板。 */
function drawFacility(g: Graphics, terrain: TerrainData, fac: ReadonlyFacilityRenderItem): void {
  if (isStationFacility(fac) && fac.status !== 'constructing') drawStation(g, terrain, fac);
  else drawDetailedFacility(g, terrain, fac);
}

/** 全部楼的分块；看得见的脏块，和灯杆变了样的块才重画。 */
export class BuildingChunks {
  private readonly terrain: TerrainData;
  private readonly graphics = new ChunkedGraphics('city-building-built-chunks');
  private readonly dirtyChunks = new Set<number>();
  /** 每个分块上次画的是哪些灯杆。 */
  private readonly drawnProps = new Map<number, readonly StreetProp[]>();
  private index: BuildingIndex = indexBuildings(null);
  private props: StreetPropSource = { listProps: () => NO_PROPS };
  private visibleCount = 0;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
  }

  get view(): Container {
    return this.graphics.view;
  }

  get stats(): { readonly active: number; readonly visible: number; readonly dirty: number } {
    return {
      active: [...this.graphics.chunks].length,
      visible: this.visibleCount,
      dirty: this.dirtyChunks.size,
    };
  }

  setIndex(index: BuildingIndex): void {
    this.index = index;
  }

  setProps(props: StreetPropSource): void {
    this.props = props;
  }

  markDirty(chunkIdx: number): void {
    this.dirtyChunks.add(chunkIdx);
  }

  /** 画过的和有楼的分块全部重画。 */
  markAllDirty(): void {
    for (const chunkIdx of this.graphics.chunks) this.dirtyChunks.add(chunkIdx);
    for (const chunkIdx of this.index.byChunk.keys()) this.dirtyChunks.add(chunkIdx);
  }

  hide(): void {
    this.view.visible = false;
    this.visibleCount = 0;
  }

  show(visibleChunks: readonly ChunkCoord[]): void {
    this.view.visible = true;
    const visible = new Set(visibleChunks.map(({ index }) => index));
    for (const chunkIdx of visible) {
      const props = this.props.listProps(chunkIdx);
      const hasNewProps = props !== (this.drawnProps.get(chunkIdx) ?? NO_PROPS);
      if (this.dirtyChunks.delete(chunkIdx) || hasNewProps) this.redraw(chunkIdx, props);
    }
    this.graphics.showOnly((chunkIdx) => visible.has(chunkIdx));
    this.visibleCount = [...this.graphics.chunks].filter((idx) => visible.has(idx)).length;
  }

  destroy(): void {
    this.dirtyChunks.clear();
    this.graphics.destroy();
  }

  private redraw(chunkIdx: number, props: readonly StreetProp[]): void {
    this.drawnProps.set(chunkIdx, props);
    this.graphics.redraw(chunkIdx, (g) => {
      let waiting = [...props].sort((a, b) => a.x + a.y - b.x - b.y);
      for (const entry of this.index.byChunk.get(chunkIdx) ?? []) {
        for (const prop of waiting) if (isBehind(prop, entry.item)) prop.draw(g);
        waiting = waiting.filter((prop) => !isBehind(prop, entry.item));
        this.drawEntry(g, entry);
      }
      for (const prop of waiting) prop.draw(g);
    });
  }

  private drawEntry(g: Graphics, { kind, item }: ChunkDrawEntry): void {
    if (kind === 'facility') drawFacility(g, this.terrain, item);
    else drawDetailedBuilding(g, this.terrain, item, this.terrain.header.climate);
  }
}
