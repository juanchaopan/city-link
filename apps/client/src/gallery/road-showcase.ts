/** 道路画法的效果页场景：一张图里并排放许多小图，时钟定住，每次画出来都一样。 */

import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import { type CityMapView, createCityMapView } from '../render/city-map-view';
import { tileToWorld } from '../render/map-camera';
import { createFlatTerrain, snapshotRoads } from '../render/road-test-kit';
import type { UiLayoutMetrics } from '../ui/screens/types';
import { createText } from '../ui/text';
import { tokens } from '../ui/tokens';
import { ROAD_SHEETS, type RoadCell, type RoadGalleryScreenId, SHEET_ORIGIN } from './road-sheets';

/** 把 `frame` 里的画面留成一张图；之后原来的内容就销毁了。 */
export type CaptureView = (view: Container, frame: Rectangle) => Container;

const TILE_CENTER = 0.5;
const GAP = 4;
/** 镜头最多放到这么大，再近就把整张图放大。 */
const MAX_CAMERA_ZOOM = 2;
/** 分块一帧只画几个，这么多帧以后都画完了。 */
const SETTLE_FRAMES = 140;
/** 路上开着车、红灯前排着队的时刻。 */
const BUSY_TIME_MS = 30_500;
const LINK_LOAD = 900;
const LINK_CAPACITY = 2_000;

/** 每条路两个方向都有一样多的车。 */
function withTraffic(snapshot: ReadonlyRoadRenderSnapshot): ReadonlyRoadRenderSnapshot {
  const loads = snapshot.transport.getTrafficLoads();
  const links = loads.links.map((link) => ({
    ...link,
    forward: LINK_LOAD,
    backward: LINK_LOAD,
    capacity: LINK_CAPACITY,
  }));
  return {
    ...snapshot,
    transport: { ...snapshot.transport, getTrafficLoads: () => ({ ...loads, links }) },
  };
}

function createCellMap(cell: RoadCell, { width, height }: Rectangle): CityMapView {
  const { roads, roundabouts = [], focus = [0, 0], zoom, timeMs = BUSY_TIME_MS } = cell;
  const terrain = createFlatTerrain();
  cell.shapeTerrain?.(terrain);
  const map = createCityMapView({ terrain, viewport: { width, height } });
  const center = tileToWorld(
    SHEET_ORIGIN[0] + focus[0] + TILE_CENTER,
    SHEET_ORIGIN[1] + focus[1] + TILE_CENTER,
  );
  const cameraZoom = Math.min(MAX_CAMERA_ZOOM, zoom);
  map.setCameraInstant(center.x, center.y, cameraZoom);
  map.setTransportFrozenTime(timeMs);
  map.setSimSnapshot(withTraffic(snapshotRoads(roads, SHEET_ORIGIN, roundabouts, terrain)));
  for (let i = 0; i < SETTLE_FRAMES; i += 1) map.update(0);
  const magnify = zoom / cameraZoom;
  map.view.scale.set(magnify);
  map.view.position.set((width / 2) * (1 - magnify), (height / 2) * (1 - magnify));
  return map;
}

/** 一张小图用一座自己的城，拍完就销毁，同时留在内存里的只有一座。 */
function captureCell(cell: RoadCell, frame: Rectangle, capture: CaptureView): Container {
  const map = createCellMap(cell, frame);
  const holder = new Container({ children: [map.view] });
  const picture = capture(holder, frame);
  holder.removeChildren();
  map.destroy();
  return picture;
}

function createCaption(title: string): Container {
  const label = createText(
    title,
    { fill: tokens.color.textPrimary, fontSize: tokens.fontSize.xs, fontWeight: 'bold' },
    false,
  );
  label.position.set(tokens.space.xs, tokens.space.xs / 2);
  const plate = new Graphics()
    .rect(
      0,
      0,
      Math.ceil(label.width) + 2 * tokens.space.xs,
      Math.ceil(label.height) + tokens.space.xs,
    )
    .fill(tokens.color.navy);
  return new Container({ children: [plate, label] });
}

/** 构造一个道路效果页场景。 */
export function buildRoadSheetShowcase(
  screenId: RoadGalleryScreenId,
  { width, height }: UiLayoutMetrics,
  capture: CaptureView,
): Container {
  const { columns, cells } = ROAD_SHEETS[screenId];
  const rows = Math.ceil(cells.length / columns);
  const cellWidth = Math.floor((width - GAP * (columns - 1)) / columns);
  const cellHeight = Math.floor((height - GAP * (rows - 1)) / rows);
  const frame = new Rectangle(0, 0, cellWidth, cellHeight);
  const children = cells.map((cell, i) => {
    const picture = captureCell(cell, frame, capture);
    const framed = new Container({ children: [picture, createCaption(cell.title)] });
    framed.position.set(
      (i % columns) * (cellWidth + GAP),
      Math.floor(i / columns) * (cellHeight + GAP),
    );
    return framed;
  });
  return new Container({ children, label: `gallery-screen-${screenId}` });
}
