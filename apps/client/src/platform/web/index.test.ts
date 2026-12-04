import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebPlatform } from './index';

interface FakeElement {
  tagName: string;
  type?: string;
  value: string;
  placeholder: string;
  textContent: string | null;
  dataset: Record<string, string>;
  style: Record<string, string>;
  children: FakeElement[];
  removed: boolean;
  focused: boolean;
  listeners: Map<string, ((event: { key?: string }) => void)[]>;
  append: (...nodes: FakeElement[]) => void;
  remove: () => void;
  focus: () => void;
  addEventListener: (event: string, fn: (e: { key?: string }) => void) => void;
}

function makeFakeElement(tagName: string): FakeElement {
  const el: FakeElement = {
    tagName,
    value: '',
    placeholder: '',
    textContent: null,
    dataset: {},
    style: {},
    children: [],
    removed: false,
    focused: false,
    listeners: new Map(),
    append(...nodes) {
      el.children.push(...nodes);
    },
    remove() {
      el.removed = true;
    },
    focus() {
      el.focused = true;
    },
    addEventListener(event, fn) {
      const list = el.listeners.get(event) ?? [];
      list.push(fn);
      el.listeners.set(event, list);
    },
  };
  return el;
}

describe('网页平台适配（COR-12 / COR-18）', () => {
  afterEach(() => {
    const root = globalThis as unknown as Record<string, unknown>;
    delete root.window;
    delete root.document;
    vi.clearAllMocks();
  });

  it('evictTerrainCache 清除内存缓存后再次下载重新调用 readTerrainFile，dismissTextInput 移除输入浮层', async () => {
    const body = makeFakeElement('body');
    const createdOverlays: FakeElement[] = [];
    const root = globalThis as unknown as Record<string, unknown>;
    root.window = {
      innerWidth: 375,
      innerHeight: 667,
      devicePixelRatio: 2,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
    };
    root.document = {
      body,
      createElement: (tag: string) => {
        const node = makeFakeElement(tag);
        if (tag === 'div') createdOverlays.push(node);
        return node;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };

    const firstBytes = new Uint8Array([1, 2, 3]);
    const secondBytes = new Uint8Array([4, 5, 6]);
    const readTerrainFile = vi
      .fn()
      .mockResolvedValueOnce(firstBytes)
      .mockResolvedValueOnce(secondBytes);

    const canvas = { style: {} } as unknown as HTMLCanvasElement;
    const platform = createWebPlatform(canvas, vi.fn(), readTerrainFile);

    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(firstBytes);
    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(firstBytes);
    expect(readTerrainFile).toHaveBeenCalledTimes(1);

    platform.evictTerrainCache('k1');
    await expect(platform.downloadTerrain('f1', 'k1')).resolves.toBe(secondBytes);
    expect(readTerrainFile).toHaveBeenCalledTimes(2);

    const onCancel = vi.fn();
    platform.requestTextInput({
      value: '青川市',
      maxLength: 12,
      onConfirm: vi.fn(),
      onCancel,
    });
    expect(body.children).toHaveLength(1);
    expect(createdOverlays[0]?.removed).toBe(false);

    platform.dismissTextInput();
    expect(createdOverlays[0]?.removed).toBe(true);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
