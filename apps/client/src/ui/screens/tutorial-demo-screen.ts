/**
 * J2-Demo 重看引导演示整屏。
 *
 * 在一块不存档的 1 级空地上自动播放五步图文演示：
 * 1. 修路 → 2. 造水厂和电厂 → 3. 划住宅和工业 → 4. 看楼长出来、收到第一笔税 → 5. 升到 2 级。
 * 演示完全只读、不触碰当前城市、不发任何奖励；顶部“退出演示”随时可关，播完自动返回 J2。
 */

import { Container, Graphics, Rectangle } from 'pixi.js';
import { createActionButton, createNavyBackdrop, resolveTopBarY } from '../components';
import { createText } from '../text';
import { tokens } from '../tokens';
import { drawCargoBoat } from './onboarding-draw';
import type { ScreenView, UiLayoutMetrics } from './types';

const { color, fontSize, radius, size, space } = tokens;

/** 每一步自动停留时长（毫秒）。 */
export const TUTORIAL_DEMO_STEP_MS = 2_600;

export interface TutorialDemoStep {
  readonly index: number;
  readonly title: string;
  readonly description: string;
}

export const TUTORIAL_DEMO_STEPS: readonly TutorialDemoStep[] = [
  { index: 0, title: '修路', description: '先在空地上拖出一条道路，把城里的地连通起来' },
  {
    index: 1,
    title: '造水厂和电厂',
    description: '水厂靠河建、电厂贴路建，水电沿道路自动送到片区',
  },
  { index: 2, title: '划住宅和工业', description: '沿路划出绿色住宅区和黄色工业区，准备迎接入住' },
  {
    index: 3,
    title: '看楼长出来、收到第一笔税',
    description: '有路有水电，建筑自动生长并按小时入账第一笔税收',
  },
  {
    index: 4,
    title: '升到 2 级',
    description: '经验攒满后点左上发光徽章升到 2 级，内河码头解锁、河面货船顺流启航',
  },
];

export interface TutorialDemoScreenOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialStepIndex?: number;
  readonly paused?: boolean;
  readonly onExit: () => void;
}

export interface TutorialDemoScreenHandle extends ScreenView {
  getStepIndex(): number;
  setStepIndex(index: number): void;
}

function drawDemoGroundAndRiver(g: Graphics, w: number, h: number): void {
  g.roundRect(0, 0, w, h, radius.l).fill(0x9ec872);
  g.poly([0, h * 0.72, w, h * 0.56, w, h * 0.74, 0, h * 0.9]).fill(0x4aa8de);
  g.moveTo(0, h * 0.79)
    .lineTo(w, h * 0.63)
    .stroke({ color: 0x84d2f6, width: 2, alpha: 0.7 });
  g.roundRect(0, 0, w, h, radius.l).stroke({ color: color.gold, width: 2 });
}

function drawDemoStepRoad(g: Graphics, w: number, h: number, highlight: boolean): void {
  const rx1 = w * 0.16;
  const rx2 = w * 0.84;
  const ry = h * 0.44;
  const branchX = w * 0.48;
  g.moveTo(rx1, ry)
    .lineTo(rx2, ry)
    .moveTo(branchX, h * 0.16)
    .lineTo(branchX, h * 0.68)
    .stroke({ color: color.roadAsphalt, width: 16, cap: 'round' });
  g.moveTo(rx1 + 8, ry)
    .lineTo(rx2 - 8, ry)
    .stroke({ color: color.goldLight, width: 2, alpha: 0.85 });
  if (highlight) {
    g.roundRect(rx1 - 10, ry - 14, rx2 - rx1 + 20, 28, 12).stroke({
      color: color.starGold,
      width: 3,
    });
  }
}

function drawDemoStepUtilities(g: Graphics, w: number, h: number, highlight: boolean): void {
  // 河边水厂（蓝）
  const wx = w * 0.34;
  const wy = h * 0.56;
  g.roundRect(wx, wy, 36, 26, 5)
    .fill(color.utilityWater)
    .stroke({ color: color.navyDark, width: 2 });
  // 路边电厂（黄）
  const px = w * 0.56;
  const py = h * 0.2;
  g.roundRect(px, py, 36, 26, 5).fill(color.utilityPower).stroke({ color: color.brown, width: 2 });
  if (highlight) {
    g.circle(wx + 18, wy + 13, 24).stroke({ color: color.cyanLight, width: 2.5 });
    g.circle(px + 18, py + 13, 24).stroke({ color: color.starGold, width: 2.5 });
  }
}

function drawDemoStepZones(g: Graphics, w: number, h: number, highlight: boolean): void {
  // 绿色住宅区
  const resX = w * 0.18;
  const resY = h * 0.2;
  g.roundRect(resX, resY, w * 0.24, h * 0.18, 6)
    .fill({ color: color.zoneResidential, alpha: 0.55 })
    .stroke({ color: color.greenDark, width: highlight ? 2.5 : 1.5 });
  // 黄色工业区
  const indX = w * 0.58;
  const indY = h * 0.5;
  g.roundRect(indX, indY, w * 0.24, h * 0.14, 6)
    .fill({ color: color.zoneIndustrial, alpha: 0.55 })
    .stroke({ color: color.goldStroke, width: highlight ? 2.5 : 1.5 });
}

function drawDemoStepBuildingsAndTax(
  stage: Container,
  w: number,
  h: number,
  highlight: boolean,
): void {
  const g = new Graphics();
  // 住宅楼群
  const resBaseX = w * 0.21;
  const resBaseY = h * 0.23;
  for (let i = 0; i < 3; i += 1) {
    const bx = resBaseX + i * 24;
    g.roundRect(bx, resBaseY, 18, 22, 3).fill(0xe8c48d).stroke({ color: color.brown, width: 1.5 });
    g.rect(bx + 3, resBaseY + 4, 5, 5).fill(color.skyMid);
    g.rect(bx + 10, resBaseY + 4, 5, 5).fill(color.skyMid);
  }
  // 工业厂房
  const indX = w * 0.61;
  const indY = h * 0.52;
  g.roundRect(indX, indY, 26, 20, 3).fill(0xd9b34c).stroke({ color: color.brown, width: 1.5 });
  g.roundRect(indX + 32, indY + 2, 22, 18, 3)
    .fill(0xc49c3d)
    .stroke({ color: color.brown, width: 1.5 });
  stage.addChild(g);

  if (highlight) {
    const taxBadge = new Container();
    taxBadge.position.set(Math.round(w * 0.28), Math.round(h * 0.1));
    taxBadge.addChild(
      new Graphics()
        .roundRect(0, 0, 74, 28, 14)
        .fill(color.goldBright)
        .stroke({ color: color.goldStroke, width: 2 }),
    );
    const label = createText(
      '+¥ 税收',
      { fill: color.brown, fontSize: fontSize.xs, fontWeight: 'bold' },
      false,
    );
    label.anchor.set(0.5, 0.5);
    label.position.set(37, 14);
    taxBadge.addChild(label);
    stage.addChild(taxBadge);
  }
}

function drawDemoStepLevelUp(stage: Container, w: number, h: number): void {
  const boat = new Graphics();
  boat.label = 'tutorial-demo-boat';
  const bx = w * 0.54;
  const by = h * 0.72;
  const angleRad = Math.atan2(h * 0.56 - h * 0.72, w);
  drawCargoBoat(boat, { cx: bx, cy: by, angleRad, wakePhase01: 0.4, scale: 1.05 });
  stage.addChild(boat);

  const badge = new Container();
  badge.position.set(Math.round(w / 2), Math.round(h * 0.4));
  badge.addChild(
    new Graphics()
      .circle(0, 0, 42)
      .fill({ color: color.goldBright, alpha: 0.42 })
      .circle(0, 0, 32)
      .fill(color.navySurface)
      .stroke({ color: color.starGold, width: 4 }),
  );
  const txt = createText(
    'Lv2',
    { fill: color.goldBright, fontSize: fontSize.heading, fontWeight: 'bold' },
    false,
  );
  txt.anchor.set(0.5, 0.5);
  badge.addChild(txt);
  stage.addChild(badge);
}

function renderDemoScene(stage: Container, stepIndex: number, w: number, h: number): void {
  for (const ch of stage.removeChildren()) ch.destroy({ children: true });
  const g = new Graphics();
  drawDemoGroundAndRiver(g, w, h);
  if (stepIndex >= 0) drawDemoStepRoad(g, w, h, stepIndex === 0);
  if (stepIndex >= 1) drawDemoStepUtilities(g, w, h, stepIndex === 1);
  if (stepIndex >= 2) drawDemoStepZones(g, w, h, stepIndex === 2);
  stage.addChild(g);
  if (stepIndex >= 3) drawDemoStepBuildingsAndTax(stage, w, h, stepIndex === 3);
  if (stepIndex >= 4) drawDemoStepLevelUp(stage, w, h);
}

function createDemoTopBar(
  metrics: UiLayoutMetrics,
  onExit: () => void,
): {
  readonly view: Container;
  readonly stepLabel: ReturnType<typeof createText>;
  readonly bottomY: number;
} {
  const bar = new Container();
  const topY = resolveTopBarY(metrics);
  const leftX = space.m;
  const rightReserve = metrics.capsuleRight > 0 ? metrics.capsuleRight + space.s : space.m;

  const pillW = 112;
  const pillH = size.topBarHeight;
  const pillY = topY + Math.round((size.minTouch - pillH) / 2);
  bar.addChild(
    new Graphics()
      .roundRect(leftX, pillY, pillW, pillH, radius.pill)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const stepLabel = createText(
    '演示 1 / 5',
    { fill: color.goldLight, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  stepLabel.label = 'tutorial-demo-step-counter';
  stepLabel.anchor.set(0.5, 0.5);
  stepLabel.position.set(leftX + pillW / 2, pillY + pillH / 2);
  bar.addChild(stepLabel);

  const exitW = 98;
  const exitBtn = createActionButton({
    label: '退出演示',
    variant: 'cyan',
    width: exitW,
    height: size.minTouch,
    fontSize: fontSize.caption,
    onPress: onExit,
  });
  exitBtn.label = 'tutorial-demo-exit-btn';
  exitBtn.position.set(
    Math.max(leftX + pillW + space.s, metrics.width - rightReserve - exitW),
    topY,
  );
  bar.addChild(exitBtn);

  const bottomY = Math.max(
    topY + size.minTouch,
    metrics.capsuleBottom > 0 ? metrics.capsuleBottom + 4 : 0,
  );
  return { view: bar, stepLabel, bottomY };
}

function createDemoCaptionCard(contentW: number) {
  const captionCard = new Container();
  captionCard.label = 'tutorial-demo-caption-card';
  captionCard.addChild(
    new Graphics()
      .roundRect(0, 0, contentW, 112, radius.l)
      .fill(color.parchment)
      .stroke({ color: color.parchmentBorder, width: 2.5 }),
  );
  const titleText = createText(
    '',
    { fill: color.ink, fontSize: fontSize.title, fontWeight: 'bold' },
    false,
  );
  titleText.label = 'tutorial-demo-step-title';
  titleText.position.set(space.l, space.m);

  const descText = createText(
    '',
    {
      fill: color.brown,
      fontSize: fontSize.body,
      wordWrap: true,
      wordWrapWidth: contentW - space.l * 2,
      lineHeight: 20,
    },
    false,
  );
  descText.position.set(space.l, space.m + 28);
  captionCard.addChild(titleText, descText);
  return { view: captionCard, titleText, descText };
}

function buildTutorialDemoLayout(options: TutorialDemoScreenOptions) {
  const { metrics } = options;
  const view = new Container();
  view.label = 'tutorial-demo-screen';
  const bg = createNavyBackdrop(metrics.width, metrics.height);
  bg.eventMode = 'static';
  bg.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  bg.on('pointerdown', (e) => {
    e.stopPropagation();
  });
  const topBar = createDemoTopBar(metrics, options.onExit);
  const pad = space.l;
  const contentW = Math.max(240, metrics.width - pad * 2);
  const sceneH = Math.min(
    340,
    Math.max(210, metrics.height - topBar.bottomY - metrics.bottom - 180),
  );
  const sceneLayer = new Container();
  sceneLayer.label = 'tutorial-demo-scene';
  sceneLayer.position.set(pad, topBar.bottomY + space.l);
  const caption = createDemoCaptionCard(contentW);
  caption.view.position.set(pad, sceneLayer.y + sceneH + space.l);
  view.addChild(bg, topBar.view, sceneLayer, caption.view);
  return { view, topBar, sceneLayer, caption, contentW, sceneH };
}

/** 创建 J2-Demo 五步自动演示画面（不存档、不改动当前城市、不发奖励）。 */
export function createTutorialDemoScreen(
  options: TutorialDemoScreenOptions,
): TutorialDemoScreenHandle {
  const { view, topBar, sceneLayer, caption, contentW, sceneH } = buildTutorialDemoLayout(options);
  let stepIndex = Math.max(
    0,
    Math.min(TUTORIAL_DEMO_STEPS.length - 1, options.initialStepIndex ?? 0),
  );
  let stepElapsedMs = 0;
  let exited = false;

  const applyStep = (idx: number) => {
    stepIndex = Math.max(0, Math.min(TUTORIAL_DEMO_STEPS.length - 1, idx));
    const step = TUTORIAL_DEMO_STEPS[stepIndex] ?? TUTORIAL_DEMO_STEPS[0];
    topBar.stepLabel.text = `演示 ${String(stepIndex + 1)} / ${String(TUTORIAL_DEMO_STEPS.length)}`;
    if (step) {
      caption.titleText.text = `${String(stepIndex + 1)}. ${step.title}`;
      caption.descText.text = step.description;
    }
    renderDemoScene(sceneLayer, stepIndex, contentW, sceneH);
  };

  applyStep(stepIndex);
  return {
    view,
    getStepIndex: () => stepIndex,
    setStepIndex(idx) {
      stepElapsedMs = 0;
      applyStep(idx);
    },
    tickFrame(deltaMs) {
      if (options.paused || exited || deltaMs <= 0) return;
      stepElapsedMs += deltaMs;
      while (stepElapsedMs >= TUTORIAL_DEMO_STEP_MS && !exited) {
        stepElapsedMs -= TUTORIAL_DEMO_STEP_MS;
        if (stepIndex + 1 < TUTORIAL_DEMO_STEPS.length) applyStep(stepIndex + 1);
        else {
          exited = true;
          options.onExit();
        }
      }
    },
    destroy() {
      exited = true;
      view.destroy({ children: true });
    },
  };
}
