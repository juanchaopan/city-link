/** 新手引导共用的矢量绘制基元（跳过胶囊、向导头像、脉冲手指、河船与目标小签图标）。 */

import { ButtonContainer } from '@pixi/ui';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';

const { color, fontSize, size } = tokens;

/** 引导遮罩挖空与手指指向所用的屏幕坐标矩形。 */
export interface OnboardingTargetRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly shape?: 'circle' | 'roundRect';
  readonly radius?: number;
}

/** 右侧胶囊下方“跳过”按钮尺寸（宽 52、视觉高 36，纵向热区扩展至 44px）。 */
export const ONBOARDING_SKIP_BTN_WIDTH = 52;
export const ONBOARDING_SKIP_BTN_HEIGHT = 36;

/** 创建深蓝金边圆角“跳过”胶囊按钮（触控区高度 ≥ 44px）。 */
export function createOnboardingSkipButton(
  onPress?: () => void,
  label = 'city-onboarding-skip-button',
): ButtonContainer {
  const w = ONBOARDING_SKIP_BTN_WIDTH;
  const h = ONBOARDING_SKIP_BTN_HEIGHT;
  const visual = new Container();
  visual.addChild(
    new Graphics()
      .roundRect(0, 2, w, h, h / 2)
      .fill({ color: color.scrim, alpha: 0.3 })
      .roundRect(0, 0, w, h, h / 2)
      .fill(color.navySurface)
      .stroke({ color: color.gold, width: 2 }),
  );
  const text = createText(
    '跳过',
    { fill: color.textPrimary, fontSize: fontSize.body, fontWeight: 'bold' },
    false,
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(w / 2, h / 2);
  visual.addChild(text);

  const btn = new ButtonContainer(visual);
  btn.label = label;
  const padY = Math.max(0, Math.ceil((size.minTouch - h) / 2));
  btn.hitArea = new Rectangle(0, -padY, w, Math.max(h, size.minTouch));
  btn.on('pointerdown', (event) => {
    event.stopPropagation();
  });
  if (onPress) {
    btn.onPress.connect(() => {
      onPress();
    });
  }
  return btn;
}

/** 绘制底部向导条左侧的建筑师小头像（安全帽 + 橙色工装背心，对齐 A3 标注 ②）。 */
export function createArchitectAvatar(): Container {
  const root = new Container();
  root.label = 'onboarding-architect-avatar';
  const g = new Graphics();
  // 橙色工装马甲与双肩
  g.roundRect(5, 25, 26, 15, 7).fill(color.dockBuild).stroke({ color: color.brown, width: 1.4 });
  g.rect(14, 26, 8, 13).fill(color.goldLight);
  g.rect(10, 26, 3, 13).fill(color.starGold);
  g.rect(23, 26, 3, 13).fill(color.starGold);
  // 头部与柔和面部
  g.circle(18, 18, 9).fill(color.goldLight).stroke({ color: color.brown, width: 1.3 });
  g.circle(15, 18, 1.3).fill(color.ink);
  g.circle(21, 18, 1.3).fill(color.ink);
  g.moveTo(18 + 3 * Math.cos(0.15), 20.5 + 3 * Math.sin(0.15))
    .arc(18, 20.5, 3, 0.15, Math.PI - 0.15)
    .stroke({ color: color.brown, width: 1.2 });
  // 黄色安全帽与帽檐
  g.moveTo(8, 13)
    .arc(18, 13, 10, Math.PI, 0)
    .closePath()
    .fill(color.sunGold)
    .stroke({ color: color.goldStroke, width: 1.4 });
  g.roundRect(6, 11.5, 24, 3.5, 1.8)
    .fill(color.starGold)
    .stroke({ color: color.goldStroke, width: 1.2 });
  g.roundRect(15.5, 4.5, 5, 7, 2).fill(color.goldBright);
  root.addChild(g);
  return root;
}

/** 计算手指点击脉冲的缩放与波纹进度（0..1，峰值在 0.5）。 */
export function computePointerPulseMetrics(phase01: number): {
  readonly scale: number;
  readonly rippleRadius: number;
  readonly rippleAlpha: number;
} {
  const clamped = ((phase01 % 1) + 1) % 1;
  const press = 0.5 - 0.5 * Math.cos(clamped * Math.PI * 2);
  return {
    scale: 1 - press * 0.12,
    rippleRadius: 10 + clamped * 16,
    rippleAlpha: Math.max(0, (1 - clamped) * 0.72),
  };
}

/** 绘制卡通指向手指及外圈淡金波纹（尖端位于局部原点 `(0, 0)`）。 */
export function drawPointerFinger(
  g: Graphics,
  options: { readonly scale: number; readonly rippleRadius: number; readonly rippleAlpha: number },
): void {
  g.clear();
  if (options.rippleAlpha > 0.02) {
    g.circle(0, 0, options.rippleRadius).stroke({
      color: color.starGold,
      width: 2.2,
      alpha: options.rippleAlpha,
    });
  }
  const s = options.scale;
  // 投影与暖杏色手掌/食指（指向左上原点）
  g.circle(12 * s, 18 * s, 11 * s).fill({ color: color.scrim, alpha: 0.25 });
  g.roundRect(-2 * s, 0, 8.5 * s, 20 * s, 4.2 * s)
    .fill(color.dockBuildLight)
    .stroke({ color: color.brown, width: 1.6 });
  g.circle(11 * s, 17 * s, 10.5 * s)
    .fill(color.dockBuildLight)
    .stroke({ color: color.brown, width: 1.6 });
  // 弯曲的其余三指轮廓
  g.roundRect(6 * s, 8 * s, 6.5 * s, 8 * s, 3 * s)
    .fill(color.goldLight)
    .stroke({ color: color.brown, width: 1.2 });
  g.roundRect(12 * s, 10 * s, 6 * s, 8 * s, 3 * s)
    .fill(color.goldLight)
    .stroke({ color: color.brown, width: 1.2 });
  g.roundRect(16 * s, 13 * s, 5.5 * s, 7.5 * s, 2.8 * s)
    .fill(color.goldLight)
    .stroke({ color: color.brown, width: 1.2 });
  // 指尖高光
  g.circle(2.2 * s, 4.2 * s, 2.1 * s).fill(color.goldBright);
}

interface BoatTransform {
  readonly cx: number;
  readonly cy: number;
  readonly cosA: number;
  readonly sinA: number;
}

/** 围绕指定点旋转二维偏移。 */
function rotatePt(tf: BoatTransform, lx: number, ly: number): readonly [number, number] {
  return [tf.cx + lx * tf.cosA - ly * tf.sinA, tf.cy + lx * tf.sinA + ly * tf.cosA];
}

function drawBoatWake(g: Graphics, tf: BoatTransform, wakePhase01: number): void {
  const pulse = 0.7 + 0.3 * Math.sin(wakePhase01 * Math.PI * 2);
  const stern = rotatePt(tf, -16, 0);
  const leftFar = rotatePt(tf, -36 - pulse * 6, -11);
  const rightFar = rotatePt(tf, -36 - pulse * 6, 11);
  const leftMid = rotatePt(tf, -27, -6);
  const rightMid = rotatePt(tf, -27, 6);
  g.moveTo(stern[0], stern[1])
    .lineTo(leftFar[0], leftFar[1])
    .moveTo(stern[0], stern[1])
    .lineTo(rightFar[0], rightFar[1])
    .stroke({ color: color.textPrimary, width: 2.2, alpha: 0.65, cap: 'round' });
  g.moveTo(leftMid[0], leftMid[1])
    .lineTo(rightMid[0], rightMid[1])
    .stroke({ color: color.skyMid, width: 1.6, alpha: 0.55, cap: 'round' });
}

/** 绘制引导结束与 J2-Demo 共用的卡通河面货船与白色船尾水纹（朝向 `angleRad`）。 */
export function drawCargoBoat(
  g: Graphics,
  params: {
    readonly cx: number;
    readonly cy: number;
    readonly angleRad: number;
    readonly wakePhase01: number;
    readonly scale?: number;
  },
): void {
  const s = params.scale ?? 1;
  const tf: BoatTransform = {
    cx: params.cx,
    cy: params.cy,
    cosA: Math.cos(params.angleRad) * s,
    sinA: Math.sin(params.angleRad) * s,
  };

  drawBoatWake(g, tf, params.wakePhase01);

  // 船体（深蓝底 + 白色船舷）
  const hullPts = [
    rotatePt(tf, 18, 0),
    rotatePt(tf, 8, -8),
    rotatePt(tf, -15, -7),
    rotatePt(tf, -15, 7),
    rotatePt(tf, 8, 8),
  ].flat();
  g.poly(hullPts).fill(color.navySurface).stroke({ color: color.textPrimary, width: 1.6 });

  const deckPts = [
    rotatePt(tf, 13, 0),
    rotatePt(tf, 6, -5.5),
    rotatePt(tf, -12, -5),
    rotatePt(tf, -12, 5),
    rotatePt(tf, 6, 5.5),
  ].flat();
  g.poly(deckPts).fill(color.parchment);

  // 集装箱货舱与白色驾驶室
  const cargoPts = [
    rotatePt(tf, 7, -3.6),
    rotatePt(tf, -2, -3.6),
    rotatePt(tf, -2, 3.6),
    rotatePt(tf, 7, 3.6),
  ].flat();
  g.poly(cargoPts).fill(color.warningAmber).stroke({ color: color.brown, width: 1 });

  const cabinPts = [
    rotatePt(tf, -4, -4),
    rotatePt(tf, -11, -4),
    rotatePt(tf, -11, 4),
    rotatePt(tf, -4, 4),
  ].flat();
  g.poly(cabinPts).fill(color.textPrimary).stroke({ color: color.navyBorder, width: 1 });
}

/** 绘制 A3b 目标小签内的迷你房屋图标。 */
export function drawGoalHouseGlyph(g: Graphics, cx: number, cy: number): void {
  g.poly([cx, cy - 6, cx + 6.5, cy - 0.5, cx - 6.5, cy - 0.5])
    .fill(color.dangerLight)
    .stroke({ color: color.brown, width: 1 });
  g.rect(cx - 4.8, cy - 0.5, 9.6, 6.5)
    .fill(color.parchment)
    .stroke({ color: color.brown, width: 1 });
  g.rect(cx - 1.5, cy + 1.5, 3, 4.5).fill(color.brown);
}

/** 绘制 A3b 目标小签内的迷你金币图标。 */
export function drawGoalCoinGlyph(g: Graphics, cx: number, cy: number): void {
  g.circle(cx, cy, 6).fill(color.gold).stroke({ color: color.goldDark, width: 1.2 });
  g.circle(cx, cy, 3.6).stroke({ color: color.goldBright, width: 1 });
}

/** 绘制 A3b 目标小签单项完成状态（绿勾 ✓ 或空心圆 ○）。 */
export function drawGoalCheckGlyph(g: Graphics, cx: number, cy: number, done: boolean): void {
  if (done) {
    g.circle(cx, cy, 6.5).fill(color.green).stroke({ color: color.greenLight, width: 1 });
    g.moveTo(cx - 3.2, cy + 0.2)
      .lineTo(cx - 0.6, cy + 3)
      .lineTo(cx + 3.6, cy - 2.6)
      .stroke({ color: color.textPrimary, width: 1.8, cap: 'round', join: 'round' });
    return;
  }
  g.circle(cx, cy, 5.5).stroke({ color: color.textSecondary, width: 1.6 });
}
