import { Container, Graphics } from 'pixi.js';

/** 一个图层，每个分块一个 Graphics，有内容的分块才创建；按分块编号从远到近叠放。 */
export class ChunkedGraphics {
  readonly view = new Container();
  private readonly byChunk = new Map<number, Graphics>();

  constructor(label: string) {
    this.view.label = label;
  }

  get chunks(): Iterable<number> {
    return this.byChunk.keys();
  }

  /** 重画一个分块；新建的要等 `showOnly` 才显示，什么都没画出来时释放它的 Graphics。 */
  redraw(chunkIdx: number, draw: (g: Graphics) => void): void {
    const existing = this.byChunk.get(chunkIdx);
    const g = existing ?? new Graphics({ visible: false });
    g.clear();
    draw(g);
    if (g.context.instructions.length === 0) {
      this.byChunk.delete(chunkIdx);
      g.destroy();
    } else if (!existing) {
      const below = [...this.chunks].filter((other) => other < chunkIdx).length;
      this.byChunk.set(chunkIdx, g);
      this.view.addChildAt(g, below);
    }
  }

  showOnly(isVisible: (chunkIdx: number) => boolean): void {
    for (const [chunkIdx, g] of this.byChunk) g.visible = isVisible(chunkIdx);
  }

  destroy(): void {
    this.byChunk.clear();
    this.view.destroy({ children: true });
  }
}
