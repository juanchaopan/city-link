import { TOTAL_CHUNKS } from './map-camera';

/** 脏块队列每帧最多重绘的分块数，避免单帧掉帧。 */
export const MAX_BAKE_PER_FRAME = 2;

/** 脏块去重队列：保证每帧最多重绘 maxPerFrame（默认 2）块。 */
export class DirtyChunkQueue {
  private readonly flags = new Uint8Array(TOTAL_CHUNKS);
  private readonly queue: number[] = [];
  private head = 0;

  get pendingCount(): number {
    return this.queue.length - this.head;
  }

  hasDirty(): boolean {
    return this.pendingCount > 0;
  }

  markDirty(index: number): void {
    if (index < 0 || index >= TOTAL_CHUNKS) return;
    if (this.flags[index] === 1) return;
    this.flags[index] = 1;
    this.queue.push(index);
  }

  markAllDirty(): void {
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      this.markDirty(i);
    }
  }

  flush(maxPerFrame: number | undefined, bakeFn: (index: number) => void): number {
    const budget = Math.max(0, Math.floor(maxPerFrame ?? MAX_BAKE_PER_FRAME));
    let baked = 0;
    while (baked < budget && this.head < this.queue.length) {
      const idx = this.queue[this.head] ?? -1;
      this.head += 1;
      if (idx < 0 || this.flags[idx] === 0) continue;
      this.flags[idx] = 0;
      bakeFn(idx);
      baked += 1;
    }
    if (this.head >= this.queue.length) {
      this.queue.length = 0;
      this.head = 0;
    }
    return baked;
  }
}
