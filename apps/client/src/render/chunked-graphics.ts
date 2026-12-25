import { Container, Graphics } from 'pixi.js';

/** 一个图层，每个分块一个 Graphics，有内容的分块才创建。 */
export class ChunkedGraphics {
  readonly view = new Container();
  private readonly byChunk = new Map<number, Graphics>();

  constructor(label: string) {
    this.view.label = label;
  }

  get chunks(): Iterable<number> {
    return this.byChunk.keys();
  }

  /** 重画一个分块；什么都没画出来时释放它的 Graphics。 */
  redraw(chunkIdx: number, draw: (g: Graphics) => void): void {
    const existing = this.byChunk.get(chunkIdx);
    const g = existing ?? new Graphics();
    g.clear();
    draw(g);
    if (g.context.instructions.length === 0) {
      this.byChunk.delete(chunkIdx);
      g.destroy();
    } else if (!existing) {
      this.byChunk.set(chunkIdx, g);
      this.view.addChild(g);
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
