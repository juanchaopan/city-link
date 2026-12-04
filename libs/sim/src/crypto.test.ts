import { describe, expect, it } from 'vitest';
import { decodeUtf8, encodeUtf8 } from './binary-io';
import { crc32, sha256Hex } from './crypto';

describe('crypto (pure TS deterministic CRC32 & SHA-256)', () => {
  describe('crc32', () => {
    it('匹配 IEEE 802.3 标准测试向量', () => {
      expect(crc32(new Uint8Array(0))).toBe(0x00000000);
      expect(crc32(encodeUtf8('123456789'))).toBe(0xcbf43926);
      expect(crc32(encodeUtf8('abc'))).toBe(0x352441c2);
      expect(crc32(encodeUtf8('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339);
    });

    it('修改任意单字节均改变校验和且结果恒为无符号 32 位整数', () => {
      const data = encodeUtf8('city-link-save-payload-check');
      const base = crc32(data);
      expect(base).toBeGreaterThanOrEqual(0);
      expect(base).toBeLessThanOrEqual(0xffffffff);

      const mutated = new Uint8Array(data);
      mutated[7] = (mutated[7] ?? 0) ^ 0x01;
      expect(crc32(mutated)).not.toBe(base);
    });
  });

  describe('sha256Hex', () => {
    it('匹配 FIPS 180-4 标准测试向量（空串、abc、双块、长输入）', () => {
      expect(sha256Hex(new Uint8Array(0))).toBe(
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      );
      expect(sha256Hex(encodeUtf8('abc'))).toBe(
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      );
      expect(
        sha256Hex(encodeUtf8('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')),
      ).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
      expect(
        sha256Hex(
          encodeUtf8(
            'abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu',
          ),
        ),
      ).toBe('cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1');
    });

    it('匹配 1,000,000 字节长输入官方测试向量且输出严格 64 位小写十六进制', () => {
      const millionA = new Uint8Array(1_000_000);
      millionA.fill(0x61); // 'a'
      const digest = sha256Hex(millionA);
      expect(digest).toBe('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0');
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    });

    it('边界填充长度 55 / 56 / 63 / 64 字节均保持确定性一致', () => {
      for (const length of [55, 56, 57, 63, 64, 65, 119, 120, 128]) {
        const buf = new Uint8Array(length);
        for (let i = 0; i < length; i++) {
          buf[i] = (i * 31 + 17) & 0xff;
        }
        const h1 = sha256Hex(buf);
        const h2 = sha256Hex(buf.slice());
        expect(h1).toBe(h2);
        expect(h1).toMatch(/^[0-9a-f]{64}$/);
      }
    });
  });

  describe('UTF-8 编解码往返', () => {
    it('正确往返 ASCII、简体中文与四字节 Emoji', () => {
      const sample = '城市首席规划师 CityLink 🏙️🚄 #29';
      expect(decodeUtf8(encodeUtf8(sample))).toBe(sample);
    });
  });
});
