/** 车和车流箭头共用的小图：都朝右画，用的时候再转向、染色。 */

import { BufferImageSource, Rectangle, Texture } from 'pixi.js';

/** 小图的种类。 */
export type ParticleShape = 'car' | 'bus' | 'arrow';

type Pixel = readonly [number, number, number];

/** 小图边长的份数，画法里的长度都以一份为单位。 */
export const PARTICLE_UNITS = 16;
/** 车身占小图多长、多宽。 */
export const BODY_UNITS = {
  car: { length: 14, width: 7 },
  bus: { length: 15, width: 4.6 },
} as const;

/** 每一份画几个像素；手机上放到最大也清楚。 */
const PIXELS_PER_UNIT = 2;
/** 小图的边长（像素）。 */
export const PARTICLE_CELL = PARTICLE_UNITS * PIXELS_PER_UNIT;
/** 贴图的边长是 2 的幂才能生成缩小用的多级小图。 */
const ATLAS_COLUMNS = 4;
const SHAPES: readonly ParticleShape[] = ['car', 'bus', 'arrow'];
const WHITE: Pixel = [255, 255, 255];
const OUTLINE: Pixel = [38, 48, 58];
const GLASS: Pixel = [70, 92, 112];
/** 车身深色的边有多宽，车窗离车边多远。 */
const OUTLINE_UNITS = 0.9;
const GLASS_INSET = 1.4;

/** 一块车窗从车身中心往前多远到多远。 */
type GlassRange = readonly [from: number, to: number];

/** 前后窗；其余的地方是白色，用的时候再染色。 */
const GLASS_RANGES: Readonly<Record<keyof typeof BODY_UNITS, readonly GlassRange[]>> = {
  car: [
    [1.7, 3.8],
    [-4.2, -2.7],
  ],
  bus: [
    [4.9, 6.1],
    [-6.3, -5.6],
  ],
};

const isOnGlass = (ranges: readonly GlassRange[], dx: number): boolean =>
  ranges.some(([from, to]) => dx >= from && dx <= to);

/** 车身上一点的颜色，`dx`、`dy` 离车身中心量；车身外面返回 null。 */
function paintBody(kind: keyof typeof BODY_UNITS, dx: number, dy: number): Pixel | null {
  const { length, width } = BODY_UNITS[kind];
  const inset = Math.min(length / 2 - Math.abs(dx), width / 2 - Math.abs(dy));
  if (inset < 0) return null;
  if (inset < OUTLINE_UNITS) return OUTLINE;
  const isInsideFrame = width / 2 - Math.abs(dy) >= GLASS_INSET;
  return isInsideFrame && isOnGlass(GLASS_RANGES[kind], dx) ? GLASS : WHITE;
}

function paintArrow(dx: number, dy: number): Pixel | null {
  const tip = 5 - Math.abs(dy) * 1.6;
  return Math.abs(dy) > 5 || dx > tip || dx < tip - 5 ? null : WHITE;
}

function paintShape(shape: ParticleShape, dx: number, dy: number): Pixel | null {
  return shape === 'arrow' ? paintArrow(dx, dy) : paintBody(shape, dx, dy);
}

/** 三种小图拼成的一张贴图。 */
export class ParticleAtlas {
  private readonly source: BufferImageSource;
  private readonly textures: ReadonlyMap<ParticleShape, Texture>;

  constructor() {
    const width = PARTICLE_CELL * ATLAS_COLUMNS;
    const pixels = new Uint8Array(width * PARTICLE_CELL * 4);
    const toUnits = (pixel: number): number => (pixel + 0.5) / PIXELS_PER_UNIT - PARTICLE_UNITS / 2;
    SHAPES.forEach((shape, column) => {
      for (let i = 0; i < PARTICLE_CELL * PARTICLE_CELL; i += 1) {
        const x = i % PARTICLE_CELL;
        const y = Math.floor(i / PARTICLE_CELL);
        const color = paintShape(shape, toUnits(x), toUnits(y));
        if (color) pixels.set([...color, 255], (y * width + column * PARTICLE_CELL + x) * 4);
      }
    });
    this.source = new BufferImageSource({
      resource: pixels,
      width,
      height: PARTICLE_CELL,
      format: 'rgba8unorm',
      scaleMode: 'linear',
      autoGenerateMipmaps: true,
    });
    this.textures = new Map(
      SHAPES.map((shape, column) => [
        shape,
        new Texture({
          source: this.source,
          frame: new Rectangle(column * PARTICLE_CELL, 0, PARTICLE_CELL, PARTICLE_CELL),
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
