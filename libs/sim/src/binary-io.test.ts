import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { compressGzipDeterministic, decompressGzipBounded } from './binary-io';

describe('binary-io 流式防 gzip 炸弹解压', () => {
  it('正常载荷在不同分块尺寸边界均能无损往返解压', () => {
    for (const size of [0, 1, 64, 1_024, 4_096, 65_536]) {
      const raw = new Uint8Array(size);
      for (let i = 0; i < size; i++) {
        raw[i] = (i * 31 + 17) & 0xff;
      }
      const gz = compressGzipDeterministic(raw);
      const out = decompressGzipBounded(gz, 0, 2 * 1024 * 1024, 8 * 1024 * 1024);
      expect(out).toEqual(raw);
    }
  });

  it('伪造尾部 ISIZE 的超大解压炸弹在流式解压中立即中止抛错', () => {
    // 构造 16 MB 全零载荷（压缩后约 16 KB），再把尾部 4 字节 ISIZE 篡改为 128 字节
    const bombRaw = new Uint8Array(16 * 1024 * 1024);
    const forgedGz = gzipSync(bombRaw, { mtime: 0 }).slice();
    new DataView(forgedGz.buffer).setUint32(forgedGz.byteLength - 4, 128, true);

    expect(() => decompressGzipBounded(forgedGz, 16, 2 * 1024 * 1024, 8 * 1024 * 1024)).toThrow(
      /exceeds bound/i,
    );
  });

  it('伪造偏大 ISIZE 时因实际解压长度不匹配而拒绝', () => {
    const gz = gzipSync(new Uint8Array(64), { mtime: 0 }).slice();
    new DataView(gz.buffer).setUint32(gz.byteLength - 4, 256, true);
    expect(() => decompressGzipBounded(gz, 16, 1024, 1024)).toThrow(/size mismatch/i);
  });

  it('拒绝拼接的多成员 gzip 流', () => {
    const m1 = gzipSync(new Uint8Array([1, 2, 3, 4]), { mtime: 0 });
    const m2 = gzipSync(new Uint8Array([5, 6, 7, 8]), { mtime: 0 });
    const concat = new Uint8Array(m1.byteLength + m2.byteLength);
    concat.set(m1, 0);
    concat.set(m2, m1.byteLength);
    // 把尾部 ISIZE 改成 8 尝试伪装成 8 字节单流
    new DataView(concat.buffer).setUint32(concat.byteLength - 4, 8, true);
    expect(() => decompressGzipBounded(concat, 1, 1024, 1024)).toThrow(/Multi-member/i);
  });
});
