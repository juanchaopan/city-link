import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryDatabase } from '../adapters/memory/store';
import { createMemoryTradeRepository } from '../adapters/memory/trade-repository';
import { createTradeService, type AdGrantDoc } from '../modules/trade';
import { createAdCallbackHandler, isAdCallbackHttpEvent } from './ad-callback';

const TEST_TOKEN = 'secret-wechat-ad-token-2026';
const TEST_AES_KEY_BUF = Buffer.from(
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  'hex',
);
const TEST_AES_KEY = TEST_AES_KEY_BUF.toString('base64').replace(/=+$/, '');
const TEST_APP_ID = 'wx1234567890abcdef';

function sha256Sort(parts: readonly string[]): string {
  return createHash('sha256')
    .update([...parts].sort().join(''), 'utf8')
    .digest('hex');
}

function applyPkcs7Padding32(data: Buffer): Buffer {
  const blockSize = 32;
  const remainder = data.length % blockSize;
  const padLen = remainder === 0 ? blockSize : blockSize - remainder;
  return Buffer.concat([data, Buffer.alloc(padLen, padLen)]);
}

function encryptWeChatPayload(
  payload: Record<string, unknown>,
  aesKeyBase64 = TEST_AES_KEY,
  mutatePadded?: (padded: Buffer) => Buffer,
): string {
  const keyBuf = Buffer.from(`${aesKeyBase64}=`, 'base64');
  const iv = keyBuf.subarray(0, 16);
  const randomPrefix = randomBytes(16);
  const msgBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(msgBuf.length, 0);
  const appIdBuf = Buffer.from(TEST_APP_ID, 'utf8');
  const raw = Buffer.concat([randomPrefix, lenBuf, msgBuf, appIdBuf]);
  const padded = mutatePadded ? mutatePadded(applyPkcs7Padding32(raw)) : applyPkcs7Padding32(raw);

  const cipher = createCipheriv('aes-256-cbc', keyBuf, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString('base64');
}

function buildSignedPostEvent(
  payload: Record<string, unknown>,
  options: {
    token?: string;
    aesKey?: string;
    timestamp?: string;
    nonce?: string;
    encryptOverride?: string;
    signatureOverride?: string;
    base64Body?: boolean;
    mutatePadded?: (padded: Buffer) => Buffer;
  } = {},
) {
  const token = options.token ?? TEST_TOKEN;
  const timestamp = options.timestamp ?? '1700000100';
  const nonce = options.nonce ?? 'nonce-abc';
  const encrypt =
    options.encryptOverride ??
    encryptWeChatPayload(payload, options.aesKey ?? TEST_AES_KEY, options.mutatePadded);
  const signature = options.signatureOverride ?? sha256Sort([token, timestamp, nonce, encrypt]);
  const jsonBody = JSON.stringify({ encrypt });
  return {
    httpMethod: 'POST',
    path: '/adCallback',
    queryStringParameters: {
      msg_signature: signature,
      timestamp,
      nonce,
    },
    body: options.base64Body ? Buffer.from(jsonBody, 'utf8').toString('base64') : jsonBody,
    isBase64Encoded: Boolean(options.base64Body),
  };
}

function createHarness(
  config: { token: string; aesKey: string } = { token: TEST_TOKEN, aesKey: TEST_AES_KEY },
) {
  let nowMs = 1_700_000_000_000;
  const db = createMemoryDatabase();
  const trade = createTradeService({
    repository: createMemoryTradeRepository(db),
    now: () => nowMs,
  });
  const handler = createAdCallbackHandler({
    trade,
    now: () => nowMs,
    getConfig: () => config,
  });
  const seedGrant = (overrides: Partial<AdGrantDoc> = {}): AdGrantDoc => {
    const doc: AdGrantDoc = {
      id: 'grant-1',
      player_id: 'player-1',
      city_id: 'player-1_1',
      purpose: 'video_money',
      target_id: 'player-1_1',
      state: 'pending',
      transaction_id: null,
      shown_at: nowMs - 5_000,
      verified_at: null,
      executed_at: null,
      result: null,
      ...overrides,
    };
    db.adGrants.set(doc.id, doc);
    return doc;
  };
  return {
    db,
    trade,
    handler,
    seedGrant,
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('HTTP 激励广告回调处理器（ad-callback）', () => {
  it('isAdCallbackHttpEvent 准确识别微信云开发 HTTP 回调事件并排除非回调事件', () => {
    expect(isAdCallbackHttpEvent({ httpMethod: 'GET', path: '/adCallback' })).toBe(true);
    expect(isAdCallbackHttpEvent({ httpMethod: 'POST', path: '/game/adCallback/' })).toBe(true);
    expect(
      isAdCallbackHttpEvent({
        httpMethod: 'GET',
        path: '/any',
        queryStringParameters: { echostr: 'hi' },
      }),
    ).toBe(true);
    expect(
      isAdCallbackHttpEvent({
        httpMethod: 'POST',
        path: '/any',
        queryStringParameters: { msg_signature: 'abc' },
      }),
    ).toBe(true);

    expect(isAdCallbackHttpEvent(null)).toBe(false);
    expect(isAdCallbackHttpEvent({ Type: 'Timer', TriggerName: 'tick' })).toBe(false);
    expect(isAdCallbackHttpEvent({ action: 'ping', protocolVersion: 12 })).toBe(false);
    expect(isAdCallbackHttpEvent({ httpMethod: 'GET', path: '/other' })).toBe(false);
  });

  it('GET 验签通过原样返回 echostr，签名错误或未配置 token 返回 403', async () => {
    const { handler } = createHarness();
    const timestamp = '1700000001';
    const nonce = 'nonce-get';
    const echostr = 'echo-challenge-123';
    const signature = sha256Sort([TEST_TOKEN, timestamp, nonce]);

    const okRes = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: { signature, timestamp, nonce, echostr },
    });
    expect(okRes).toEqual({
      statusCode: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: echostr,
    });

    const badSig = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: { signature: '0'.repeat(64), timestamp, nonce, echostr },
    });
    expect(badSig.statusCode).toBe(403);

    const noTokenHarness = createHarness({ token: '', aesKey: TEST_AES_KEY });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const noTokenRes = await noTokenHarness.handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: { signature, timestamp, nonce, echostr },
    });
    expect(noTokenRes.statusCode).toBe(403);
    expect(errSpy).toHaveBeenCalledOnce();
    errSpy.mockRestore();
  });

  it('POST 合法 AES-256-CBC 解密确认（直接字符串与 JSON custom_data、base64 编码体）并返回 is_valid: true', async () => {
    const { db, handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-str', player_id: 'player-a' });
    seedGrant({ id: 'grant-json', player_id: 'player-b' });

    const res1 = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-001',
        user_id: 'player-a',
        custom_data: 'grant-str',
      }),
    );
    expect(res1.statusCode).toBe(200);
    expect(JSON.parse(res1.body)).toEqual({ is_valid: true });
    expect(db.adGrants.get('grant-str')).toMatchObject({
      state: 'verified',
      transaction_id: 'tx-001',
    });

    const res2 = await handler(
      buildSignedPostEvent(
        {
          transaction_id: 'tx-002',
          user_id: 'player-b',
          custom_data: JSON.stringify({ adGrantId: 'grant-json' }),
        },
        { base64Body: true },
      ),
    );
    expect(res2.statusCode).toBe(200);
    expect(JSON.parse(res2.body)).toEqual({ is_valid: true });
    expect(db.adGrants.get('grant-json')).toMatchObject({
      state: 'verified',
      transaction_id: 'tx-002',
    });
  });

  it('同一 transaction_id 重试幂等返回 is_valid: true，拿同一 transaction_id 重放另一 adGrantId 返回 is_valid: false', async () => {
    const { db, handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-1', player_id: 'player-1' });
    seedGrant({ id: 'grant-2', player_id: 'player-1' });

    const first = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-dup',
        user_id: 'player-1',
        custom_data: 'grant-1',
      }),
    );
    expect(JSON.parse(first.body)).toEqual({ is_valid: true });

    // 同 transaction_id + 同 adGrantId 重试 -> 幂等通过
    const retry = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-dup',
        user_id: 'player-1',
        custom_data: 'grant-1',
      }),
    );
    expect(retry.statusCode).toBe(200);
    expect(JSON.parse(retry.body)).toEqual({ is_valid: true });

    // 同 transaction_id 重放给 grant-2 -> 拒绝，grant-2 保持 pending
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const replay = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-dup',
        user_id: 'player-1',
        custom_data: 'grant-2',
      }),
    );
    expect(replay.statusCode).toBe(200);
    expect(JSON.parse(replay.body)).toEqual({ is_valid: false });
    expect(db.adGrants.get('grant-2')?.state).toBe('pending');
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it('签名错、篡改密文、非法 PKCS#7 填充、未配环境变量一律返回 403 且日志不泄露任何密钥或明文', async () => {
    const { handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-sec', player_id: 'secret-player-id-999' });

    const errLogs: string[] = [];
    const warnLogs: string[] = [];
    const errSpy = vi.spyOn(console, 'error').mockImplementation((msg) => {
      errLogs.push(String(msg));
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((msg) => {
      warnLogs.push(String(msg));
    });

    const sensitivePayload = {
      transaction_id: 'secret-tx-888',
      user_id: 'secret-player-id-999',
      custom_data: 'grant-sec',
    };

    // 1. 签名错误 -> 403
    const badSig = await handler(
      buildSignedPostEvent(sensitivePayload, { signatureOverride: 'a'.repeat(64) }),
    );
    expect(badSig.statusCode).toBe(403);

    // 2. 篡改密文（重新用正确密钥签名以触发解密阶段失败）-> 403
    const validEnc = encryptWeChatPayload(sensitivePayload);
    const rawBuf = Buffer.from(validEnc, 'base64');
    rawBuf[rawBuf.length - 1] = (rawBuf[rawBuf.length - 1] ?? 0) ^ 0xff;
    const tamperedEnc = rawBuf.toString('base64');
    const tampered = await handler(
      buildSignedPostEvent(sensitivePayload, { encryptOverride: tamperedEnc }),
    );
    expect(tampered.statusCode).toBe(403);

    // 3. 非法 PKCS#7 填充（末字节为 33 超出上限，或填充字节不一致）-> 403
    const badPad = await handler(
      buildSignedPostEvent(sensitivePayload, {
        mutatePadded: (buf) => {
          const copy = Buffer.from(buf);
          copy[copy.length - 1] = 4;
          copy[copy.length - 2] = 99;
          return copy;
        },
      }),
    );
    expect(badPad.statusCode).toBe(403);

    // 4. 未配环境变量 -> 403
    const unconfigured = createHarness({ token: '', aesKey: '' });
    const noEnv = await unconfigured.handler(buildSignedPostEvent(sensitivePayload));
    expect(noEnv.statusCode).toBe(403);

    const allLogs = [...errLogs, ...warnLogs].join('\n');
    expect(allLogs.length).toBeGreaterThan(0);
    expect(allLogs).not.toContain(TEST_TOKEN);
    expect(allLogs).not.toContain(TEST_AES_KEY);
    expect(allLogs).not.toContain(tamperedEnc);
    expect(allLogs).not.toContain('secret-player-id-999');
    expect(allLogs).not.toContain('secret-tx-888');

    errSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('未知 adGrantId、玩家 user_id 不匹配、缺失必填字段返回 200 { is_valid: false }，其他 HTTP 方法返回 405', async () => {
    const { handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-owned', player_id: 'player-owner' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const unknownRes = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-unknown',
        user_id: 'player-owner',
        custom_data: 'grant-missing',
      }),
    );
    expect(unknownRes.statusCode).toBe(200);
    expect(JSON.parse(unknownRes.body)).toEqual({ is_valid: false });

    const mismatchRes = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-mismatch',
        user_id: 'player-other',
        custom_data: 'grant-owned',
      }),
    );
    expect(mismatchRes.statusCode).toBe(200);
    expect(JSON.parse(mismatchRes.body)).toEqual({ is_valid: false });

    const missingFieldRes = await handler(
      buildSignedPostEvent({
        transaction_id: 'tx-empty',
        user_id: 'player-owner',
        custom_data: '',
      }),
    );
    expect(missingFieldRes.statusCode).toBe(200);
    expect(JSON.parse(missingFieldRes.body)).toEqual({ is_valid: false });

    const putRes = await handler({ httpMethod: 'PUT', path: '/adCallback' });
    expect(putRes.statusCode).toBe(405);

    warnSpy.mockRestore();
  });

  it('POST 支持四字段全部在 query 中且 body 为空或缺失，非空非法 JSON body 仍返回 403', async () => {
    const { db, handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-q1', player_id: 'player-q' });
    seedGrant({ id: 'grant-q2', player_id: 'player-q' });
    seedGrant({ id: 'grant-q3', player_id: 'player-q' });

    const makeQueryOnlyEvent = (txId: string, grantId: string, body: unknown) => {
      const timestamp = '1700000200';
      const nonce = `nonce-${txId}`;
      const encrypt = encryptWeChatPayload({
        transaction_id: txId,
        user_id: 'player-q',
        custom_data: grantId,
      });
      const signature = sha256Sort([TEST_TOKEN, timestamp, nonce, encrypt]);
      return {
        httpMethod: 'POST',
        path: '/adCallback',
        queryStringParameters: {
          msg_signature: signature,
          timestamp,
          nonce,
          encrypt,
        },
        ...(body !== undefined ? { body } : {}),
      };
    };

    // body: ''
    const emptyBodyRes = await handler(makeQueryOnlyEvent('tx-q1', 'grant-q1', ''));
    expect(emptyBodyRes.statusCode).toBe(200);
    expect(JSON.parse(emptyBodyRes.body)).toEqual({ is_valid: true });
    expect(db.adGrants.get('grant-q1')?.state).toBe('verified');

    // body: undefined
    const undefBodyRes = await handler(makeQueryOnlyEvent('tx-q2', 'grant-q2', undefined));
    expect(undefBodyRes.statusCode).toBe(200);
    expect(JSON.parse(undefBodyRes.body)).toEqual({ is_valid: true });
    expect(db.adGrants.get('grant-q2')?.state).toBe('verified');

    // 非空非法 JSON body -> 403
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const invalidJsonRes = await handler(makeQueryOnlyEvent('tx-q3', 'grant-q3', '{bad-json'));
    expect(invalidJsonRes.statusCode).toBe(403);
    expect(db.adGrants.get('grant-q3')?.state).toBe('pending');
    warnSpy.mockRestore();
  });

  it('POST 原始 JSON、base64 与对象 body 超过 32 KB 直接返回 403 且不进入解密或仓储', async () => {
    const { db, trade, handler, seedGrant } = createHarness();
    seedGrant({ id: 'grant-big', player_id: 'player-big' });
    const verifySpy = vi.spyOn(trade, 'verifyAdCallback');
    const warnLogs: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((msg) => {
      warnLogs.push(String(msg));
    });

    const validEncrypt = encryptWeChatPayload({
      transaction_id: 'tx-big',
      user_id: 'player-big',
      custom_data: 'grant-big',
    });
    const timestamp = '1700000300';
    const nonce = 'nonce-big';
    const signature = sha256Sort([TEST_TOKEN, timestamp, nonce, validEncrypt]);

    // 1. 原始 JSON body 超过 32 KB
    const oversizedPadding = 'X'.repeat(32 * 1024 + 16);
    const oversizedJsonBody = JSON.stringify({ encrypt: validEncrypt, padding: oversizedPadding });
    const jsonRes = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: { msg_signature: signature, timestamp, nonce },
      body: oversizedJsonBody,
      isBase64Encoded: false,
    });
    expect(jsonRes.statusCode).toBe(403);

    // 2. isBase64Encoded: true 超大 base64 body（> 32 KB）
    const oversizedBase64Body = Buffer.from(
      JSON.stringify({ encrypt: validEncrypt, padding: 'Y'.repeat(25 * 1024) }),
      'utf8',
    ).toString('base64');
    expect(oversizedBase64Body.length).toBeGreaterThan(32 * 1024);
    const b64Res = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: { msg_signature: signature, timestamp, nonce },
      body: oversizedBase64Body,
      isBase64Encoded: true,
    });
    expect(b64Res.statusCode).toBe(403);

    // 3. 多字节 UTF-8 字符长度 <= 32 KB 但字节数 > 32 KB
    const multiByteBody = JSON.stringify({ encrypt: validEncrypt, note: '汉'.repeat(12 * 1024) });
    expect(multiByteBody.length).toBeLessThan(32 * 1024);
    expect(Buffer.byteLength(multiByteBody, 'utf8')).toBeGreaterThan(32 * 1024);
    const utf8Res = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: { msg_signature: signature, timestamp, nonce },
      body: multiByteBody,
      isBase64Encoded: false,
    });
    expect(utf8Res.statusCode).toBe(403);

    // 4. 非字符串对象 body 超过体积上限或包含非法嵌套对象
    const bigObjRes = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: { msg_signature: signature, timestamp, nonce },
      body: { encrypt: validEncrypt, padding: 'Z'.repeat(32 * 1024 + 1) },
    });
    expect(bigObjRes.statusCode).toBe(403);

    const nestedObjRes = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: { msg_signature: signature, timestamp, nonce },
      body: { encrypt: validEncrypt, nested: { a: 1 } },
    });
    expect(nestedObjRes.statusCode).toBe(403);

    expect(verifySpy).not.toHaveBeenCalled();
    expect(db.adGrants.get('grant-big')?.state).toBe('pending');
    const allLogs = warnLogs.join('\n');
    expect(allLogs).not.toContain(oversizedPadding.slice(0, 32));
    expect(allLogs).not.toContain(validEncrypt);
    expect(allLogs).not.toContain(TEST_TOKEN);

    warnSpy.mockRestore();
  });

  it('GET 超长 echostr/nonce/timestamp/signature 与 POST 超长 encrypt/字段直接返回 403 且日志脱敏', async () => {
    const { trade, handler } = createHarness();
    const verifySpy = vi.spyOn(trade, 'verifyAdCallback');
    const warnLogs: string[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation((msg) => {
      warnLogs.push(String(msg));
    });

    const timestamp = '1700000400';
    const nonce = 'nonce-ok';
    const validGetSig = sha256Sort([TEST_TOKEN, timestamp, nonce]);

    // GET: 超长 echostr (> 256)
    const longEchostr = 'e'.repeat(257);
    const resLongEcho = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: {
        signature: validGetSig,
        timestamp,
        nonce,
        echostr: longEchostr,
      },
    });
    expect(resLongEcho.statusCode).toBe(403);

    // GET: 超长 nonce (> 128)
    const longNonce = 'n'.repeat(129);
    const resLongNonce = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: {
        signature: sha256Sort([TEST_TOKEN, timestamp, longNonce]),
        timestamp,
        nonce: longNonce,
        echostr: 'ok',
      },
    });
    expect(resLongNonce.statusCode).toBe(403);

    // GET: 超长 timestamp (> 32)
    const longTimestamp = '1'.repeat(33);
    const resLongTs = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: {
        signature: sha256Sort([TEST_TOKEN, longTimestamp, nonce]),
        timestamp: longTimestamp,
        nonce,
        echostr: 'ok',
      },
    });
    expect(resLongTs.statusCode).toBe(403);

    // GET: 超长 signature (> 64) 与非法非十六进制 signature
    const longSig = 'a'.repeat(65);
    const resLongSig = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: {
        signature: longSig,
        timestamp,
        nonce,
        echostr: 'ok',
      },
    });
    expect(resLongSig.statusCode).toBe(403);

    const nonHexSig = 'z'.repeat(64);
    const resNonHexSig = await handler({
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: {
        signature: nonHexSig,
        timestamp,
        nonce,
        echostr: 'ok',
      },
    });
    expect(resNonHexSig.statusCode).toBe(403);

    // POST: 超长 encrypt (> 16 KB，但整体 JSON body 仍 <= 32 KB)
    const longEncrypt = 'A'.repeat(16 * 1024 + 1);
    const resLongEncrypt = await handler({
      httpMethod: 'POST',
      path: '/adCallback',
      queryStringParameters: {
        msg_signature: sha256Sort([TEST_TOKEN, timestamp, nonce, longEncrypt]),
        timestamp,
        nonce,
      },
      body: JSON.stringify({ encrypt: longEncrypt }),
    });
    expect(resLongEncrypt.statusCode).toBe(403);

    // POST: 超长 nonce (> 128) 与非法 signature
    const resPostLongNonce = await handler(
      buildSignedPostEvent(
        { transaction_id: 'tx-1', user_id: 'u-1', custom_data: 'g-1' },
        { nonce: longNonce },
      ),
    );
    expect(resPostLongNonce.statusCode).toBe(403);

    const resPostBadSig = await handler(
      buildSignedPostEvent(
        { transaction_id: 'tx-1', user_id: 'u-1', custom_data: 'g-1' },
        { signatureOverride: 'g'.repeat(64) },
      ),
    );
    expect(resPostBadSig.statusCode).toBe(403);

    expect(verifySpy).not.toHaveBeenCalled();
    const allLogs = warnLogs.join('\n');
    expect(allLogs).not.toContain(longEchostr);
    expect(allLogs).not.toContain(longNonce);
    expect(allLogs).not.toContain(longSig);
    expect(allLogs).not.toContain(longEncrypt.slice(0, 64));
    expect(allLogs).not.toContain(TEST_TOKEN);

    warnSpy.mockRestore();
  });
});
