/** 灯头正面的小图：放行时间相同的灯头共用一格，变色时只改这一格的像素，不重画灯杆和楼。 */

import { BufferImageSource, Rectangle, Texture } from 'pixi.js';
import { type LightColor, lightColorAt, type LightWindow } from './signal-cycle';
import { LAMP_BOX } from './signal-post';

type Rgb = readonly [number, number, number];

/** 一格多大（像素），高宽比和灯箱一样。 */
const CELL_WIDTH = 16;
const CELL_HEIGHT = CELL_WIDTH * 2;
const PAGE_SIZE = 256;
const COLUMNS = PAGE_SIZE / CELL_WIDTH;
const CELLS_PER_PAGE = COLUMNS * (PAGE_SIZE / CELL_HEIGHT);
const PIXELS_PER_UNIT = CELL_WIDTH / LAMP_BOX.width;
/** 亮着的灯画多大（世界像素），从上往下红、黄、绿各在灯箱的哪里。 */
const LIGHT_RADIUS = 0.62;
const LIGHT_ROW: Readonly<Record<LightColor, number>> = { red: 0.2, yellow: 0.5, green: 0.8 };
const LIGHT_RGB: Readonly<Record<LightColor, Rgb>> = {
  red: [0xff, 0x4b, 0x3e],
  yellow: [0xff, 0xc5, 0x31],
  green: [0x3e, 0xe0, 0x7a],
};

/** 一格的像素：只有亮着的那盏灯，其余透明，露出灯箱；边缘按覆盖多少淡出。 */
export function paintLampCell(color: LightColor): Uint8Array {
  const pixels = new Uint8Array(CELL_WIDTH * CELL_HEIGHT * 4);
  const centerY = LIGHT_ROW[color] * CELL_HEIGHT;
  const radius = LIGHT_RADIUS * PIXELS_PER_UNIT;
  for (let i = 0; i < CELL_WIDTH * CELL_HEIGHT; i += 1) {
    const dx = (i % CELL_WIDTH) + 0.5 - CELL_WIDTH / 2;
    const dy = Math.floor(i / CELL_WIDTH) + 0.5 - centerY;
    const coverage = Math.max(0, Math.min(1, radius + 0.5 - Math.hypot(dx, dy)));
    pixels.set([...LIGHT_RGB[color], Math.round(coverage * 255)], i * 4);
  }
  return pixels;
}

const LAMP_CELLS: Readonly<Record<LightColor, Uint8Array>> = {
  red: paintLampCell('red'),
  yellow: paintLampCell('yellow'),
  green: paintLampCell('green'),
};

/** 一整张贴图，装很多格。 */
interface LampPage {
  readonly pixels: Uint8Array;
  readonly source: BufferImageSource;
}

interface LampCell {
  readonly light: LightWindow;
  readonly texture: Texture;
  readonly page: LampPage;
  /** 这一格左上角的像素。 */
  readonly left: number;
  readonly top: number;
  color: LightColor;
}

function createPage(): LampPage {
  const pixels = new Uint8Array(PAGE_SIZE * PAGE_SIZE * 4);
  const source = new BufferImageSource({
    resource: pixels,
    width: PAGE_SIZE,
    height: PAGE_SIZE,
    format: 'rgba8unorm',
    scaleMode: 'linear',
    alphaMode: 'premultiply-alpha-on-upload',
  });
  return { pixels, source };
}

function writeCell({ page: { pixels }, left, top, color }: LampCell): void {
  const rowBytes = CELL_WIDTH * 4;
  for (let row = 0; row < CELL_HEIGHT; row += 1) {
    const line = LAMP_CELLS[color].subarray(row * rowBytes, (row + 1) * rowBytes);
    pixels.set(line, ((top + row) * PAGE_SIZE + left) * 4);
  }
}

/** 全部灯头的小图。 */
export class LampTextures {
  private readonly pages: LampPage[] = [];
  private readonly cells = new Map<string, LampCell>();
  private timeMs = 0;

  textureOf(light: LightWindow): Texture {
    const key = `${String(light.cycleMs)}:${String(light.startMs)}`;
    const cell = this.cells.get(key) ?? this.createCell(light);
    this.cells.set(key, cell);
    return cell.texture;
  }

  /** 时钟走到这一刻；只有变了色的格子所在的贴图才重新上传。 */
  setTime(timeMs: number): void {
    this.timeMs = timeMs;
    const changed = new Set<LampPage>();
    for (const cell of this.cells.values()) {
      const color = lightColorAt(cell.light, timeMs);
      if (color === cell.color) continue;
      cell.color = color;
      writeCell(cell);
      changed.add(cell.page);
    }
    for (const { source } of changed) source.update();
  }

  destroy(): void {
    for (const { texture } of this.cells.values()) texture.destroy(false);
    for (const { source } of this.pages) source.destroy();
    this.cells.clear();
    this.pages.length = 0;
  }

  private createCell(light: LightWindow): LampCell {
    const index = this.cells.size % CELLS_PER_PAGE;
    if (index === 0) this.pages.push(createPage());
    const page = this.pages[this.pages.length - 1] ?? createPage();
    const left = (index % COLUMNS) * CELL_WIDTH;
    const top = Math.floor(index / COLUMNS) * CELL_HEIGHT;
    const texture = new Texture({
      source: page.source,
      frame: new Rectangle(left, top, CELL_WIDTH, CELL_HEIGHT),
    });
    const color = lightColorAt(light, this.timeMs);
    const cell: LampCell = { light, texture, page, left, top, color };
    writeCell(cell);
    page.source.update();
    return cell;
  }
}
