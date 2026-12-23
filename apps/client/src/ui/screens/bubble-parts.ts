/** 地图气泡共用的零件：内容尺寸、标题、阻止点穿和道路名称。 */

import type { Container } from 'pixi.js';
import { createText } from '../text';
import { tokens } from '../tokens';

/** 气泡内容和它占的尺寸。 */
export interface BubbleContentResult {
  readonly content: Container;
  readonly width: number;
  readonly height: number;
}

/** 按在界面上的手指不传给下面的地图。 */
export function stopPointerDown(target: Container): void {
  target.on('pointerdown', (event) => {
    event.stopPropagation();
  });
}

/** 气泡第一行的标题。 */
export function createBubbleTitle(text: string): ReturnType<typeof createText> {
  return createText(
    text,
    { fill: tokens.color.ink, fontSize: tokens.fontSize.title, fontWeight: 'bold' },
    false,
  );
}

/** 道路等级的显示名。 */
export function resolveRoadGradeLabel(grade: string, elevated: boolean): string {
  if (grade === 'two_lane') return '两车道';
  if (grade === 'four_lane') return '四车道';
  return elevated ? '高架高速' : '高速公路';
}

/** 匝道和立交的显示名。 */
export function resolveRoadFacilityLabel(subtype: string | undefined): string {
  if (subtype === 'ramp') return '高速匝道';
  if (subtype === 'interchange') return '高速立交';
  return '交通设施';
}
