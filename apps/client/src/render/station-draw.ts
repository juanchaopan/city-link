/** 画货运站、客运站和地铁站口。 */

import type { TerrainData } from '@city-link/terrain/codec';
import type { Graphics } from 'pixi.js';
import type { ReadonlyFacilityRenderItem } from '../game/city-sim-bridge';
import { computeBuildingFootprintQuad, type FootprintQuad } from './building-draw';
import type { WorldPoint } from './map-camera';
import { drawTrack } from './rail-draw';
import { adjustBrightness } from './terrain-raster';

const STATION_COLOR = {
  slab: 0xc9c3b6,
  slabEdge: 0x958e80,
  platform: 0xe4dfd2,
  platformLine: 0xf2be3c,
  passengerWall: 0xf0e2c8,
  passengerRoof: 0x2f7f95,
  canopy: 0x8fd0de,
  freightWall: 0xb9b2a4,
  freightRoof: 0x9a5a3c,
  crane: 0xf0a030,
  metroPlaza: 0xd9dde2,
  metroWall: 0xe9edf1,
  metroGlass: 0x7a5cc8,
  sign: 0xffffff,
} as const;

const CONTAINER_COLORS = [0xd2553f, 0x3a7fc1, 0x4fa35c, 0xe0a93a] as const;

/** 预画图上车站的颜色和抬高的档数。 */
const BAKED_STATION_LIFT = 2;

type StationSubtype = 'rail_freight_station' | 'rail_passenger_station' | 'metro_station';

/** 占地里的一块，`along` 顺着铁轨、`across` 横着，都从 0 到 1。 */
interface PlotBox {
  readonly along: readonly [number, number];
  readonly across: readonly [number, number];
  readonly height: number;
  readonly wall: number;
  readonly roof: number;
}

/** 把“顺着、横着”的比例换成世界坐标。 */
type PlotPoint = (along: number, across: number, lift?: number) => WorldPoint;

function isStationSubtype(subtype: string): subtype is StationSubtype {
  return (
    subtype === 'rail_freight_station' ||
    subtype === 'rail_passenger_station' ||
    subtype === 'metro_station'
  );
}

/** 是不是火车站或地铁站。 */
export function isStationFacility(
  facility: Pick<ReadonlyFacilityRenderItem, 'kind' | 'subtype'>,
): boolean {
  return facility.kind === 'transport_facility' && isStationSubtype(facility.subtype);
}

/** 预画图上车站的颜色（高位是抬高的档数）；没完工时为 -1。 */
export function packBakedStationColor(facility: ReadonlyFacilityRenderItem): number {
  if (facility.status === 'constructing') return -1;
  const color = {
    rail_freight_station: STATION_COLOR.freightRoof,
    rail_passenger_station: STATION_COLOR.passengerRoof,
    metro_station: STATION_COLOR.metroGlass,
  };
  return isStationSubtype(facility.subtype)
    ? (BAKED_STATION_LIFT << 24) | color[facility.subtype]
    : -1;
}

/** 铁轨顺着占地的长边穿过车站。 */
function createPlotPoint(q: FootprintQuad, isAlongX: boolean): PlotPoint {
  return (along, across, lift = 0) => {
    const [u, v] = isAlongX ? [along, across] : [across, along];
    return {
      x: q.topX + (q.rightX - q.topX) * u + (q.leftX - q.topX) * v,
      y: q.topY + (q.rightY - q.topY) * u + (q.leftY - q.topY) * v - lift,
    };
  };
}

function fillPlot(
  g: Graphics,
  at: PlotPoint,
  { along: [a0, a1], across: [c0, c1] }: Pick<PlotBox, 'along' | 'across'>,
  style: { readonly color: number; readonly alpha: number; readonly lift?: number },
): void {
  const corners = [
    at(a0, c0, style.lift),
    at(a1, c0, style.lift),
    at(a1, c1, style.lift),
    at(a0, c1, style.lift),
  ];
  g.poly(corners.flatMap(({ x, y }) => [x, y])).fill({ color: style.color, alpha: style.alpha });
}

/** 画一个朝着镜头两面墙的方块。 */
function drawBox(g: Graphics, at: PlotPoint, box: PlotBox, alpha: number): void {
  const {
    along: [a0, a1],
    across: [c0, c1],
    height,
    wall,
    roof,
  } = box;
  const right = at(a1, c0);
  const bottom = at(a1, c1);
  const left = at(a0, c1);
  for (const [from, to, shade] of [
    [left, bottom, 0],
    [bottom, right, -30],
  ] as const) {
    g.poly([from.x, from.y, to.x, to.y, to.x, to.y - height, from.x, from.y - height]);
    g.fill({ color: adjustBrightness(wall, shade), alpha });
  }
  fillPlot(g, at, box, { color: roof, alpha, lift: height });
}

function drawPlatformLines(g: Graphics, at: PlotPoint, alpha: number): void {
  for (const across of [0.36, 0.64]) {
    const from = at(0.04, across);
    const to = at(0.96, across);
    g.moveTo(from.x, from.y).lineTo(to.x, to.y);
  }
  g.stroke({ color: STATION_COLOR.platformLine, width: 1, alpha });
}

function drawPassengerHall(g: Graphics, at: PlotPoint, alpha: number): void {
  const wall = STATION_COLOR.passengerWall;
  const roof = STATION_COLOR.passengerRoof;
  drawBox(g, at, { along: [0.12, 0.88], across: [0.04, 0.3], height: 13, wall, roof }, alpha);
  drawBox(g, at, { along: [0.4, 0.6], across: [0.04, 0.32], height: 20, wall, roof }, alpha);
  const clock = at(0.5, 0.32, 14);
  g.circle(clock.x, clock.y, 2.4).fill({ color: STATION_COLOR.sign, alpha });
  const canopy = { along: [0.1, 0.9], across: [0.68, 0.94] } as const;
  fillPlot(g, at, canopy, { color: STATION_COLOR.canopy, alpha: alpha * 0.85, lift: 9 });
}

function drawFreightYard(g: Graphics, at: PlotPoint, alpha: number): void {
  const wall = STATION_COLOR.freightWall;
  const roof = STATION_COLOR.freightRoof;
  drawBox(g, at, { along: [0.08, 0.92], across: [0.04, 0.3], height: 12, wall, roof }, alpha);
  CONTAINER_COLORS.forEach((color, i) => {
    const start = 0.1 + i * 0.21;
    const box = { along: [start, start + 0.17], across: [0.72, 0.9] } as const;
    drawBox(g, at, { ...box, height: 5 + (i % 2) * 4, wall: color, roof: color }, alpha);
  });
  const near = at(0.5, 0.96, 18);
  const far = at(0.5, 0.36, 18);
  for (const [top, foot] of [
    [near, at(0.5, 0.96)],
    [far, at(0.5, 0.36)],
    [near, far],
  ] as const) {
    g.moveTo(top.x, top.y).lineTo(foot.x, foot.y);
  }
  g.stroke({ color: STATION_COLOR.crane, width: 2, alpha });
}

function drawMetroEntrance(g: Graphics, at: PlotPoint, alpha: number): void {
  fillPlot(g, at, { along: [0, 1], across: [0, 1] }, { color: STATION_COLOR.metroPlaza, alpha });
  drawBox(
    g,
    at,
    {
      along: [0.22, 0.78],
      across: [0.26, 0.7],
      height: 9,
      wall: STATION_COLOR.metroWall,
      roof: STATION_COLOR.metroGlass,
    },
    alpha,
  );
  const sign = at(0.86, 0.86, 13);
  const foot = at(0.86, 0.86);
  g.moveTo(foot.x, foot.y).lineTo(sign.x, sign.y).stroke({ color: 0x4a5560, width: 1.4, alpha });
  g.circle(sign.x, sign.y, 4.6).fill({ color: STATION_COLOR.metroGlass, alpha });
  g.moveTo(sign.x - 2.4, sign.y + 2)
    .lineTo(sign.x - 1.5, sign.y - 2)
    .lineTo(sign.x, sign.y + 1)
    .lineTo(sign.x + 1.5, sign.y - 2)
    .lineTo(sign.x + 2.4, sign.y + 2);
  g.stroke({ color: STATION_COLOR.sign, width: 1.1, alpha });
}

/** 画一座建好的或正在拆的车站。 */
export function drawStation(
  g: Graphics,
  terrain: TerrainData,
  facility: Pick<
    ReadonlyFacilityRenderItem,
    'anchorX' | 'anchorY' | 'width' | 'depth' | 'subtype' | 'status'
  >,
): void {
  const alpha = facility.status === 'demolishing' ? 0.62 : 1;
  const at = createPlotPoint(
    computeBuildingFootprintQuad(terrain, facility, 0.04),
    facility.width >= facility.depth,
  );
  if (facility.subtype === 'metro_station') {
    drawMetroEntrance(g, at, alpha);
    return;
  }
  const plot = { along: [0, 1], across: [0, 1] } as const;
  fillPlot(g, at, plot, { color: STATION_COLOR.slabEdge, alpha });
  fillPlot(g, at, plot, { color: STATION_COLOR.slab, alpha, lift: 1.5 });
  drawPlatformLines(g, at, alpha);
  drawTrack(g, [at(0, 0.5), at(1, 0.5)]);
  if (facility.subtype === 'rail_freight_station') drawFreightYard(g, at, alpha);
  else drawPassengerHall(g, at, alpha);
}
