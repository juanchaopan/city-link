/** 反复使用的粒子：几百辆车和箭头每帧更新，不重新创建。 */

import { Particle, ParticleContainer } from 'pixi.js';
import {
  PARTICLE_CELL,
  PARTICLE_UNITS,
  type ParticleAtlas,
  type ParticleShape,
} from './particle-atlas';

/** 一个粒子画成什么样。 */
export interface ParticleLook {
  shape: ParticleShape;
  x: number;
  y: number;
  angle: number;
  alpha: number;
  tint: number;
  /** 小图的一份沿车身方向和横着各画多长（世界像素）。 */
  scaleX: number;
  scaleY: number;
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
    scaleX: 1,
    scaleY: 1,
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
    particle.scaleX = (look.scaleX * PARTICLE_UNITS) / PARTICLE_CELL;
    particle.scaleY = (look.scaleY * PARTICLE_UNITS) / PARTICLE_CELL;
  }
}
