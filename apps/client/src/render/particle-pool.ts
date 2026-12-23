/** 车和车流箭头共用的小图，以及反复使用的粒子。 */

import { BufferImageSource, Particle, ParticleContainer, Rectangle, Texture } from 'pixi.js';

/** 小图的种类，都朝右画，用的时候再转向。 */
export type ParticleShape = 'car' | 'bus' | 'arrow';

type Pixel = readonly [number, number, number];

const CELL_SIZE = 16;
const SHAPES: readonly ParticleShape[] = ['car', 'bus', 'arrow'];
const WHITE: Pixel = [255, 255, 255];
const OUTLINE: Pixel = [38, 48, 58];
const GLASS: Pixel = [70, 92, 112];

/** 取小图里一个点的颜色；空白处返回 null。白色部分用的时候再染色。 */
function paintBody(x: number, y: number, halfLength: number, halfWidth: number): Pixel | null {
  const dx = Math.abs(x - CELL_SIZE / 2 + 0.5);
  const dy = Math.abs(y - CELL_SIZE / 2 + 0.5);
  if (dx > halfLength || dy > halfWidth) return null;
  return dx > halfLength - 1 || dy > halfWidth - 1 ? OUTLINE : WHITE;
}

const PAINTERS: Readonly<Record<ParticleShape, (x: number, y: number) => Pixel | null>> = {
  car(x, y) {
    const body = paintBody(x, y, 5, 3);
    const isGlass = body === WHITE && (x === 10 || x === 5);
    return isGlass ? GLASS : body;
  },
  bus(x, y) {
    const body = paintBody(x, y, 7.5, 3.5);
    const isGlass = body === WHITE && (x === 13 || (x % 3 === 0 && (y === 5 || y === 10)));
    return isGlass ? GLASS : body;
  },
  arrow(x, y) {
    const dy = Math.abs(y - CELL_SIZE / 2 + 0.5);
    const tip = 13 - dy * 1.6;
    if (dy > 5 || x > tip || x < tip - 5) return null;
    return WHITE;
  },
};

/** 三种小图拼成的一张贴图。 */
export class ParticleAtlas {
  private readonly source: BufferImageSource;
  private readonly textures: ReadonlyMap<ParticleShape, Texture>;

  constructor() {
    const width = CELL_SIZE * SHAPES.length;
    const pixels = new Uint8Array(width * CELL_SIZE * 4);
    SHAPES.forEach((shape, cell) => {
      for (let i = 0; i < CELL_SIZE * CELL_SIZE; i += 1) {
        const x = i % CELL_SIZE;
        const y = Math.floor(i / CELL_SIZE);
        const color = PAINTERS[shape](x, y);
        if (color) pixels.set([...color, 255], (y * width + cell * CELL_SIZE + x) * 4);
      }
    });
    this.source = new BufferImageSource({
      resource: pixels,
      width,
      height: CELL_SIZE,
      format: 'rgba8unorm',
      scaleMode: 'linear',
    });
    this.textures = new Map(
      SHAPES.map((shape, cell) => [
        shape,
        new Texture({
          source: this.source,
          frame: new Rectangle(cell * CELL_SIZE, 0, CELL_SIZE, CELL_SIZE),
        }),
      ]),
    );
  }

  textureOf(shape: ParticleShape): Texture {
    return this.textures.get(shape) ?? Texture.EMPTY;
  }

  destroy(): void {
    for (const texture of this.textures.values()) texture.destroy(false);
    this.source.destroy();
  }
}

/** 一个粒子画成什么样。 */
export interface ParticleLook {
  shape: ParticleShape;
  x: number;
  y: number;
  angle: number;
  alpha: number;
  tint: number;
  scale: number;
}

/** 粒子池：数量变化时只增减显示的粒子，不重新创建。 */
export class ParticlePool {
  readonly view: ParticleContainer;
  private readonly atlas: ParticleAtlas;
  private readonly particles: Particle[] = [];
  /** 逐个填写时反复使用的一份，几百个箭头每帧更新也不产生垃圾。 */
  private readonly look: ParticleLook = {
    shape: 'car',
    x: 0,
    y: 0,
    angle: 0,
    alpha: 1,
    tint: 0xffffff,
    scale: 1,
  };

  constructor(atlas: ParticleAtlas) {
    this.atlas = atlas;
    this.view = new ParticleContainer({
      texture: atlas.textureOf('car'),
      dynamicProperties: { position: true, rotation: true, vertex: true, uvs: true, color: true },
    });
  }

  /** 每一项正好显示一个粒子；`fill` 要写全 `look` 的每个字段。 */
  show<TItem>(items: readonly TItem[], fill: (look: ParticleLook, item: TItem) => void): void {
    items.forEach((item, i) => {
      fill(this.look, item);
      this.apply(this.particles[i] ?? this.create());
    });
    const shown = this.view.particleChildren;
    if (shown.length === items.length) return;
    shown.length = 0;
    shown.push(...this.particles.slice(0, items.length));
    this.view.update();
  }

  destroy(): void {
    this.particles.length = 0;
    this.view.destroy();
  }

  private create(): Particle {
    const particle = new Particle({
      texture: this.atlas.textureOf('car'),
      anchorX: 0.5,
      anchorY: 0.5,
    });
    this.particles.push(particle);
    return particle;
  }

  private apply(particle: Particle): void {
    const { look } = this;
    particle.texture = this.atlas.textureOf(look.shape);
    particle.x = look.x;
    particle.y = look.y;
    particle.rotation = look.angle;
    particle.alpha = look.alpha;
    particle.tint = look.tint;
    particle.scaleX = look.scale;
    particle.scaleY = look.scale;
  }
}
