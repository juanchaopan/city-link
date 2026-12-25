/**
 * 公交和地铁的站点图：由运营中的线路建图，求站到站最快的走法。
 *
 * 图上一个节点是“某条线的某一站”，节点按线路编号排列，所以时间和换乘次数都相同时先取编号小的线。
 */

import type { SyncTransitLine } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { addToGroup } from './grouping';
import { popMin, pushMin } from './int-heap';
import { getMetroStationRect } from './metro-track';
import { atZero, i32At, u8At } from './sim-helpers';
import { SIM_MAP_SIZE, SIM_TILE_COUNT } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import { getLinkTime } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { findRoadStep } from './traffic-path';
import { finishSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import { listOperatingTransitLines, listRectTiles } from './transit-lines';
import type { TransitMode } from './transit-lines';

/** 一个站；停在同一处的几条线共用。 */
export interface TransitStop {
  readonly mode: TransitMode;
  /** 公交是站所在的路面格，地铁是站的锚点格。 */
  readonly tile: number;
}

/** 站点图的一条边：坐一站，或在站里换到另一条线。 */
interface TransitEdge {
  readonly target: number;
  readonly time: number;
  /** 坐的是这条线的第几段（从第几站到下一站）；换乘为 -1。 */
  readonly section: number;
}

/** 站点图；同一组通行时间、同样的线路只建一次。 */
export interface TransitNetwork {
  /** 正在运营、没有暂停的线，按编号升序。 */
  readonly lines: readonly SyncTransitLine[];
  readonly stops: readonly TransitStop[];
  readonly nodeCount: number;
  /** 节点所在的线，是 `lines` 的下标。 */
  readonly nodeLine: Int32Array;
  /** 节点所在的站，是 `stops` 的下标。 */
  readonly nodeStop: Int32Array;
  readonly nodesByStop: readonly (readonly number[])[];
  readonly edges: readonly (readonly TransitEdge[])[];
  /** 从各站出发已经算过的走法。 */
  readonly treeByStop: Map<number, TransitTree>;
}

/** 从一个站出发到各节点最快的走法。 */
export interface TransitTree {
  /** `时间 × TRANSFER_SPAN + 换乘次数`，走不到为 -1。 */
  readonly label: Float64Array;
  readonly parentNode: Int32Array;
  /** 坐到这里的最后一段；起点和换乘过来的为 -1。 */
  readonly parentSection: Int32Array;
  /** 坐过哪些种类的车，位见 `TRANSIT_MODE_BIT`。 */
  readonly modeMask: Uint8Array;
}

/** 坐过的一段：哪条线，从第几站到下一站。 */
export interface TransitRide {
  readonly line: number;
  readonly section: number;
  readonly fromStop: number;
  readonly toStop: number;
}

/** 走法标签里，时间占高位，低位放换乘次数。 */
export const TRANSFER_SPAN = 64;

/** 线路种类，按站的排列先后。 */
export const TRANSIT_MODES: readonly TransitMode[] = ['bus', 'metro'];

export const TRANSIT_MODE_BIT: Readonly<Record<TransitMode, number>> = { bus: 1, metro: 2 };

/** 全城节点数的上限是线路数上限乘每条线的站数上限，远小于这个数。 */
const NODE_KEY_SPAN = 4_096;

/** 公交站在地铁站外几格以内可以互相换乘。 */
const INTERCHANGE_REACH_TILES = 2;

/** 站的占地，含边界。 */
export interface StopRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

/** 一个站占的格子范围。 */
export function getStopRect({ mode, tile }: TransitStop, config: BalanceConfig): StopRect {
  const { width, depth } =
    mode === 'metro' ? getMetroStationRect(tile, config) : { width: 1, depth: 1 };
  const minX = tileXOf(tile);
  const minY = tileYOf(tile);
  return { minX, maxX: minX + width - 1, minY, maxY: minY + depth - 1 };
}

/** 依次访问占地往外扩几格以后、地图以内的每一格。 */
export function forEachTileAround(
  { minX, maxX, minY, maxY }: StopRect,
  reach: number,
  visit: (tile: number) => void,
): void {
  const lastX = Math.min(SIM_MAP_SIZE - 1, maxX + reach);
  const lastY = Math.min(SIM_MAP_SIZE - 1, maxY + reach);
  for (let y = Math.max(0, minY - reach); y <= lastY; y++) {
    for (let x = Math.max(0, minX - reach); x <= lastX; x++) visit(y * SIM_MAP_SIZE + x);
  }
}

/** 走向上到每一格为止累计的坐车时间：地铁每格固定，公交按路上的通行时间。 */
function accumulatePathTimes(
  { mode, path }: SyncTransitLine,
  costs: TrafficCosts,
  config: BalanceConfig,
): number[] {
  const { metroTravelTimeCentiMinPerTile } = config.traffic.transit;
  const stepTime = (from: number, to: number): number => {
    if (mode === 'metro') return metroTravelTimeCentiMinPerTile;
    const step = findRoadStep(costs.network, from, to);
    if (!step) return 0;
    const delay = step.enteredNode < 0 ? 0 : i32At(costs.nodeDelay, step.enteredNode);
    return getLinkTime(costs, step.arcCode >> 1, 1) + delay;
  };
  const times = [0];
  for (let i = 1; i < path.length; i++) {
    times.push(atZero(times, i - 1) + stepTime(atZero(path, i - 1), atZero(path, i)));
  }
  return times;
}

/** 相邻两站之间的坐车时间；环线最后一段回到第一站。 */
function computeSectionTimes(
  line: SyncTransitLine,
  costs: TrafficCosts,
  config: BalanceConfig,
): number[] {
  const times = accumulatePathTimes(line, costs, config);
  const positions: number[] = [];
  for (const stop of line.stops) {
    const stopTiles =
      line.mode === 'metro' ? listRectTiles(getMetroStationRect(stop, config)) : [stop];
    const searchFrom = positions[positions.length - 1] ?? 0;
    const found = line.path.findIndex((tile, i) => i >= searchFrom && stopTiles.includes(tile));
    positions.push(Math.max(found, searchFrom));
  }
  if (line.loop) positions.push(line.path.length - 1);
  return positions
    .slice(1)
    .map((position, i) => atZero(times, position) - atZero(times, atZero(positions, i)));
}

type TransitLayout = Pick<
  TransitNetwork,
  'lines' | 'stops' | 'nodeLine' | 'nodeStop' | 'nodesByStop'
>;

/** 每做完一条线停一次。 */
function* addRideEdges(
  edges: readonly TransitEdge[][],
  { lines }: TransitLayout,
  costs: TrafficCosts,
  config: BalanceConfig,
): TrafficSteps {
  let firstNode = 0;
  for (const line of lines) {
    const base = firstNode;
    const stopCount = line.stops.length;
    computeSectionTimes(line, costs, config).forEach((time, section) => {
      const from = base + section;
      const to = base + (section + 1 === stopCount ? 0 : section + 1);
      edges[from]?.push({ target: to, time, section });
      edges[to]?.push({ target: from, time, section });
    });
    firstNode += stopCount;
    yield;
  }
}

/** 列出可以互相换乘的两个不同的站：公交站在地铁站外不远处。 */
function listInterchanges(
  stops: readonly TransitStop[],
  config: BalanceConfig,
): (readonly [bus: number, metro: number])[] {
  const busStopByTile = new Map<number, number>();
  stops.forEach(({ mode, tile }, stop) => {
    if (mode === 'bus') busStopByTile.set(tile, stop);
  });
  const pairs: (readonly [number, number])[] = [];
  stops.forEach((metro, metroStop) => {
    if (metro.mode !== 'metro') return;
    forEachTileAround(getStopRect(metro, config), INTERCHANGE_REACH_TILES, (tile) => {
      const busStop = busStopByTile.get(tile);
      if (busStop !== undefined) pairs.push([busStop, metroStop]);
    });
  });
  return pairs;
}

function addTransferEdges(
  edges: readonly TransitEdge[][],
  { stops, nodeLine, nodesByStop }: TransitLayout,
  config: BalanceConfig,
): void {
  const { transferPenaltyCentiMin: time } = config.traffic.transit;
  const connect = (fromStop: number, toStop: number): void => {
    for (const from of nodesByStop[fromStop] ?? []) {
      for (const target of nodesByStop[toStop] ?? []) {
        if (i32At(nodeLine, from) === i32At(nodeLine, target)) continue;
        edges[from]?.push({ target, time, section: -1 });
      }
    }
  };
  stops.forEach((_, stop) => {
    connect(stop, stop);
  });
  for (const [bus, metro] of listInterchanges(stops, config)) {
    connect(bus, metro);
    connect(metro, bus);
  }
}

function listStops(lines: readonly SyncTransitLine[]): TransitStop[] {
  return TRANSIT_MODES.flatMap((mode) => {
    const tiles = lines.filter((line) => line.mode === mode).flatMap((line) => line.stops);
    return [...new Set(tiles)].sort((a, b) => a - b).map((tile) => ({ mode, tile }));
  });
}

function layOutNodes(lines: readonly SyncTransitLine[]): TransitLayout {
  const stops = listStops(lines);
  const keyOf = (mode: TransitMode, tile: number): number =>
    TRANSIT_MODE_BIT[mode] * SIM_TILE_COUNT + tile;
  const stopByKey = new Map(stops.map(({ mode, tile }, stop) => [keyOf(mode, tile), stop]));
  const nodes = lines.flatMap((line, lineIndex) =>
    line.stops.map((tile) => ({
      line: lineIndex,
      stop: stopByKey.get(keyOf(line.mode, tile)) ?? 0,
    })),
  );
  const nodeGroups = new Map<number, number[]>();
  nodes.forEach(({ stop }, node) => {
    addToGroup(nodeGroups, stop, node);
  });
  return {
    lines,
    stops,
    nodeLine: Int32Array.from(nodes, ({ line }) => line),
    nodeStop: Int32Array.from(nodes, ({ stop }) => stop),
    nodesByStop: stops.map((_, stop) => nodeGroups.get(stop) ?? []),
  };
}

function* buildTransitNetwork(
  lines: readonly SyncTransitLine[],
  costs: TrafficCosts,
  config: BalanceConfig,
): TrafficSteps<TransitNetwork> {
  const layout = layOutNodes(lines);
  yield;
  const nodeCount = layout.nodeLine.length;
  const edges = Array.from({ length: nodeCount }, (): TransitEdge[] => []);
  yield* addRideEdges(edges, layout, costs, config);
  addTransferEdges(edges, layout, config);
  yield;
  return { ...layout, nodeCount, edges, treeByStop: new Map() };
}

interface TransitCacheEntry {
  readonly transitLinesVersion: number;
  readonly network: TransitNetwork | null;
}

const TRANSIT_CACHE = new WeakMap<TrafficCosts, TransitCacheEntry>();

/** 逐步按给定的通行时间建站点图；没有正常运营的线路时返回 null。中途线路变了，要丢掉重来。 */
export function* prepareTransitNetwork(
  state: CitySimState,
  costs: TrafficCosts,
  config: BalanceConfig,
): TrafficSteps<TransitNetwork | null> {
  const { transitLinesVersion } = state;
  const cached = TRANSIT_CACHE.get(costs);
  if (cached?.transitLinesVersion === transitLinesVersion) return cached.network;
  const lines =
    state.transitLines.size === 0
      ? []
      : listOperatingTransitLines(state).filter(({ suspended }) => !suspended);
  const network = lines.length > 0 ? yield* buildTransitNetwork(lines, costs, config) : null;
  TRANSIT_CACHE.set(costs, { transitLinesVersion, network });
  return network;
}

/** 按给定的通行时间建站点图，一次做完。 */
export function getTransitNetwork(
  state: CitySimState,
  costs: TrafficCosts,
  config: BalanceConfig,
): TransitNetwork | null {
  return finishSteps(prepareTransitNetwork(state, costs, config));
}

function buildTransitTree(network: TransitNetwork, originStop: number): TransitTree {
  const { nodeCount, lines, nodeLine, edges } = network;
  const tree: TransitTree = {
    label: new Float64Array(nodeCount).fill(-1),
    parentNode: new Int32Array(nodeCount).fill(-1),
    parentSection: new Int32Array(nodeCount).fill(-1),
    modeMask: new Uint8Array(nodeCount),
  };
  const heap: number[] = [];
  const reach = (node: number, label: number): void => {
    tree.label[node] = label;
    pushMin(heap, label * NODE_KEY_SPAN + node);
  };
  const follow = (node: number, label: number, { target, time, section }: TransitEdge): void => {
    const isTransfer = section < 0;
    // 还没坐过车就换乘，等于一开始就走到另一站，不算一种走法
    if (isTransfer && i32At(tree.parentNode, node) < 0) return;
    const nextLabel = label + time * TRANSFER_SPAN + (isTransfer ? 1 : 0);
    const known = tree.label[target] ?? 0;
    if (known >= 0 && known <= nextLabel) return;
    reach(target, nextLabel);
    tree.parentNode[target] = node;
    tree.parentSection[target] = section;
    const mode = lines[i32At(nodeLine, target)]?.mode ?? 'bus';
    tree.modeMask[target] = u8At(tree.modeMask, node) | (isTransfer ? 0 : TRANSIT_MODE_BIT[mode]);
  };
  for (const node of network.nodesByStop[originStop] ?? []) reach(node, 0);
  for (let key = popMin(heap); key !== undefined; key = popMin(heap)) {
    const node = key % NODE_KEY_SPAN;
    const label = tree.label[node] ?? 0;
    if (label * NODE_KEY_SPAN + node !== key) continue;
    for (const edge of edges[node] ?? []) follow(node, label, edge);
  }
  return tree;
}

/** 从一个站出发到各节点最快的走法；算过一次就记住。 */
export function getTransitTree(network: TransitNetwork, originStop: number): TransitTree {
  const known = network.treeByStop.get(originStop);
  if (known) return known;
  const tree = buildTransitTree(network, originStop);
  network.treeByStop.set(originStop, tree);
  return tree;
}

/** 每个站各算一次出发的走法，算完一个站停一次。 */
export function* prepareTransitTrees(network: TransitNetwork): TrafficSteps {
  for (let stop = 0; stop < network.stops.length; stop++) {
    if (network.treeByStop.has(stop)) continue;
    getTransitTree(network, stop);
    yield;
  }
}
