import type { ButtonContainer } from '@pixi/ui';
import { Container, DOMAdapter, Text } from 'pixi.js';

/** 在 Node Vitest 环境中安装轻量 Canvas 适配器，供 Pixi Text 测量与视图树断言复用。 */
export function installMockCanvasAdapter(): () => void {
  const original = DOMAdapter.get();
  const mockCtx = {
    font: '',
    measureText: (str: string) => ({
      width: str.length * 14,
      actualBoundingBoxAscent: 12,
      actualBoundingBoxDescent: 4,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: str.length * 14,
      fontBoundingBoxAscent: 14,
      fontBoundingBoxDescent: 4,
    }),
    clearRect: () => undefined,
    fillText: () => undefined,
    strokeText: () => undefined,
    scale: () => undefined,
    save: () => undefined,
    restore: () => undefined,
  };
  DOMAdapter.set({
    ...original,
    getCanvasRenderingContext2D: () =>
      ({ prototype: {} }) as unknown as typeof CanvasRenderingContext2D,
    createCanvas: (width = 1, height = 1) =>
      ({
        width,
        height,
        getContext: () => mockCtx,
      }) as unknown as HTMLCanvasElement,
  });
  return () => {
    DOMAdapter.set(original);
  };
}

/** 按 label 递归查找视图节点。 */
export function findByLabel(root: Container, label: string): Container | null {
  if (root.label === label) return root;
  for (const child of root.children) {
    if (child instanceof Container) {
      const found = findByLabel(child, label);
      if (found) return found;
    }
  }
  return null;
}

/** 递归收集视图树中所有可见文本内容。 */
export function collectTexts(root: Container, out: string[] = []): string[] {
  for (const child of root.children) {
    if (child instanceof Text) {
      out.push(child.text);
    }
    if (child instanceof Container) {
      collectTexts(child, out);
    }
  }
  return out;
}

/** 触发 @pixi/ui ButtonContainer 的按下回调（仅在 enabled 时触发，模拟真实点击拦截）。 */
export function pressButton(button: ButtonContainer | null): void {
  if (!button?.enabled) return;
  button.onPress.emit(button.button);
}
