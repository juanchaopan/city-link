/** 看一栋楼、一段路或一个立交的车从哪来、到哪去（E5）。 */

import { Container, Graphics } from 'pixi.js';
import { TrafficFlowLoader } from '../../game/traffic-flow-loader';
import type { TrafficFlowRequest } from '../../game/traffic-flow-request';
import type { CityMapView } from '../../render/city-map-view';
import { createTopBarBackButton, resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import type { CityBuildHostHandle } from './city-build-host';
import { drawCommuteClockCarIcon } from './service-icons';
import type { UiLayoutMetrics } from './types';

const { color, fontSize, size, space } = tokens;

const PILL_ICON_X = 24;
const PILL_TEXT_X = 44;

/** 只写看的是什么，不能切换视图，所以没有下箭头，也点不动。 */
function createFlowTitle(text: string): Container {
  const title = new Container();
  title.label = 'traffic-flow-title';
  const label = createText(
    text,
    { fill: color.textPrimary, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  const height = size.topBarHeight;
  const background = new Graphics()
    .roundRect(0, 0, PILL_TEXT_X + Math.ceil(label.width) + space.l, height, height / 2)
    .fill(color.navySurface)
    .stroke({ color: color.gold, width: 2 });
  drawCommuteClockCarIcon(background, PILL_ICON_X, height / 2, 1.1, false);
  label.anchor.set(0, 0.5);
  label.position.set(PILL_TEXT_X, height / 2);
  title.addChild(background, label);
  return title;
}

function createFlowBar(metrics: UiLayoutMetrics, title: string, onBack: () => void): Container {
  const bar = new Container();
  bar.label = 'traffic-flow-view';
  const x = space.s + 2;
  const y = resolveTopBarY(metrics);
  const back = createTopBarBackButton('traffic-flow-back', onBack);
  back.position.set(x, y);
  const pill = createFlowTitle(title);
  pill.position.set(
    x + size.backButton + space.s,
    y + Math.round((size.backButton - size.topBarHeight) / 2),
  );
  bar.addChild(back, pill);
  return bar;
}

export interface TrafficFlowViewDeps {
  readonly metrics: UiLayoutMetrics;
  readonly layer: Container;
  readonly getMapView: () => CityMapView | null;
  readonly getBuildHost: () => CityBuildHostHandle | null;
  /** 画面定格时一次算完。 */
  readonly isFrozen: boolean;
  /** 打开前收起主界面和数据视图；关上后恢复原来的视图。 */
  readonly onOpened: () => void;
  readonly onClosed: () => void;
}

export interface TrafficFlowController {
  isOpen(): boolean;
  /** `tileIndex` 是点开气泡的那一格，返回时在这里重新打开气泡。 */
  open(request: TrafficFlowRequest, tileIndex: number): void;
  /** 关上；`shouldReopenBubble` 时回到原来的气泡。 */
  close(shouldReopenBubble: boolean): void;
  /** 每帧接着算一点车流线。 */
  step(): void;
}

/** 创建车流去向的控制器：盖住主界面，算好以后把线交给地图。 */
export function createTrafficFlowController(deps: TrafficFlowViewDeps): TrafficFlowController {
  let active: { readonly loader: TrafficFlowLoader; readonly tileIndex: number } | null = null;

  const close = (shouldReopenBubble: boolean) => {
    if (!active) return;
    const { tileIndex } = active;
    active = null;
    for (const child of deps.layer.removeChildren()) child.destroy({ children: true });
    const mapView = deps.getMapView();
    mapView?.setFlowLines(null);
    mapView?.setSelectedBuilding(null);
    mapView?.setHighlightedEmptyZoneTiles(null);
    deps.onClosed();
    if (shouldReopenBubble) deps.getBuildHost()?.openInspectBubbleAtTile(tileIndex);
  };

  const step = () => {
    if (!active) return;
    const lines = deps.isFrozen ? active.loader.finish() : active.loader.step();
    if (lines) deps.getMapView()?.setFlowLines(lines);
  };

  return {
    isOpen: () => active !== null,
    open(request, tileIndex) {
      const buildHost = deps.getBuildHost();
      const mapView = deps.getMapView();
      if (!buildHost || !mapView) return;
      close(false);
      buildHost.dismissOverlay();
      active = { loader: new TrafficFlowLoader(buildHost.simSession, request.target), tileIndex };
      deps.onOpened();
      mapView.setDataView('traffic');
      mapView.setTrafficSubMode('all');
      if (request.buildingId === null) mapView.setHighlightedEmptyZoneTiles(request.tiles);
      else mapView.setSelectedBuilding(request.buildingId, request.tiles);
      deps.layer.addChild(
        createFlowBar(deps.metrics, request.title, () => {
          close(true);
        }),
      );
      step();
    },
    close,
    step,
  };
}
