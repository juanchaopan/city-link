import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import type { TradeService } from '../modules/trade';

const TEXT_HEADERS: Record<string, string> = { 'content-type': 'text/plain; charset=utf-8' };
const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json' };
const EXPECTED_AES_KEY_BASE64_LENGTH = 43;
const EXPECTED_AES_KEY_BYTES = 32;
const AES_IV_BYTES = 16;
const AES_BLOCK_SIZE = 16;
const WECHAT_RANDOM_PREFIX_BYTES = 16;
const WECHAT_HEADER_BYTES = 20;
const WECHAT_PKCS7_BLOCK_SIZE = 32;
const BASE64_AES_KEY_PATTERN = /^[A-Za-z0-9+/]{43}$/;
const AD_CALLBACK_PATH_PATTERN = /\/adCallback\/?$/;
const MAX_AD_CALLBACK_BODY_BYTES = 32 * 1024;
const MAX_AD_CALLBACK_BODY_KEYS = 32;
const SHA256_HEX_LENGTH = 64;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const MAX_TIMESTAMP_LENGTH = 32;
const MAX_NONCE_LENGTH = 128;
const MAX_ECHOSTR_LENGTH = 256;
const MAX_ENCRYPT_LENGTH = 16 * 1024;

/** 激励广告回调校验与解密所需密钥配置。 */
export interface AdCallbackConfig {
  token: string;
  aesKey: string;
}

/** 微信云开发 HTTP 访问服务统一响应格式。 */
export interface AdCallbackHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

/** 激励广告 HTTP 回调处理函数签名。 */
export type AdCallbackHandler = (event: unknown) => Promise<AdCallbackHttpResponse>;

/** 构造激励广告 HTTP 回调处理器所需依赖。 */
export interface AdCallbackHandlerDeps {
  trade: TradeService;
  now: () => number;
  getConfig?: () => AdCallbackConfig;
}

interface HttpCallbackEvent {
  httpMethod: string;
  path?: string;
  queryStringParameters?: Record<string, unknown>;
  body?: unknown;
  isBase64Encoded?: boolean;
}

interface GetEnvelope {
  signature: string;
  timestamp: string;
  nonce: string;
  echostr: string;
}

interface PostEnvelope {
  signature: string;
  timestamp: string;
  nonce: string;
  encrypt: string;
}

type FieldPickResult =
  { status: 'ok'; value: string } | { status: 'missing' | 'too_long' | 'invalid_format' };

type EnvelopeResult<T> = { ok: true; value: T } | { ok: false; reason: string };

interface ExtractedCallbackFields {
  adGrantId: string;
  playerId: string;
  transactionId: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pickNonEmptyString(...candidates: unknown[]): string | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return null;
}

function pickBoundedNonEmptyString(maxLength: number, ...candidates: unknown[]): FieldPickResult {
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    if (candidate.length > maxLength) return { status: 'too_long' };
    const trimmed = candidate.trim();
    if (trimmed.length > 0) return { status: 'ok', value: trimmed };
  }
  return { status: 'missing' };
}

function pickSignature(...candidates: unknown[]): FieldPickResult {
  const picked = pickBoundedNonEmptyString(SHA256_HEX_LENGTH, ...candidates);
  if (picked.status !== 'ok') return picked;
  return SHA256_HEX_PATTERN.test(picked.value) ? picked : { status: 'invalid_format' };
}

function firstFieldError(...results: readonly FieldPickResult[]): string | null {
  let missing = false;
  let invalidFormat = false;
  for (const result of results) {
    if (result.status === 'too_long') return 'field_too_long';
    if (result.status === 'invalid_format') invalidFormat = true;
    if (result.status === 'missing') missing = true;
  }
  if (invalidFormat) return 'invalid_signature_format';
  return missing ? 'missing_params' : null;
}

function textResponse(statusCode: number, body: string): AdCallbackHttpResponse {
  return { statusCode, headers: { ...TEXT_HEADERS }, body };
}

function jsonValidResponse(isValid: boolean, statusCode = 200): AdCallbackHttpResponse {
  return { statusCode, headers: { ...JSON_HEADERS }, body: JSON.stringify({ is_valid: isValid }) };
}

function logCallback(
  level: 'error' | 'warn',
  event: string,
  details: Record<string, string>,
): void {
  const line = JSON.stringify({ level, event, ...details });
  if (level === 'error') {
    console.error(line);
  } else {
    console.warn(line);
  }
}

function readDefaultAdCallbackConfig(): AdCallbackConfig {
  return {
    token: process.env.AD_CALLBACK_TOKEN?.trim() ?? '',
    aesKey: process.env.AD_CALLBACK_AES_KEY?.trim() ?? '',
  };
}

function hasAdCallbackPath(path: unknown): boolean {
  if (typeof path !== 'string') return false;
  const withoutQuery = path.split('?')[0] ?? '';
  return AD_CALLBACK_PATH_PATTERN.test(withoutQuery);
}

function hasAdCallbackQueryParams(query: unknown): boolean {
  if (!isPlainRecord(query)) return false;
  return 'echostr' in query || 'signature' in query || 'msg_signature' in query;
}

/** 识别微信云开发 HTTP 访问服务转发的激励广告回调事件。 */
export function isAdCallbackHttpEvent(event: unknown): boolean {
  if (!isPlainRecord(event)) return false;
  if (typeof event.httpMethod !== 'string') return false;
  return hasAdCallbackPath(event.path) || hasAdCallbackQueryParams(event.queryStringParameters);
}

function computeSha256Signature(parts: readonly string[]): string {
  return createHash('sha256')
    .update([...parts].sort().join(''), 'utf8')
    .digest('hex');
}

function verifySignatureConstantTime(parts: readonly string[], signature: string): boolean {
  const expected = Buffer.from(computeSha256Signature(parts), 'utf8');
  const actual = Buffer.from(signature.toLowerCase(), 'utf8');
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function decodeAesKey(aesKey: string): Buffer | null {
  if (aesKey.length !== EXPECTED_AES_KEY_BASE64_LENGTH || !BASE64_AES_KEY_PATTERN.test(aesKey)) {
    return null;
  }
  const keyBuf = Buffer.from(`${aesKey}=`, 'base64');
  return keyBuf.length === EXPECTED_AES_KEY_BYTES ? keyBuf : null;
}

function stripAndVerifyPkcs7Padding(padded: Buffer): Buffer | null {
  if (padded.length === 0) return null;
  const pad = padded[padded.length - 1];
  if (pad === undefined || pad < 1 || pad > WECHAT_PKCS7_BLOCK_SIZE || pad > padded.length) {
    return null;
  }
  let mismatch = 0;
  for (let i = padded.length - pad; i < padded.length; i += 1) {
    mismatch |= (padded[i] ?? 0) ^ pad;
  }
  return mismatch === 0 ? padded.subarray(0, padded.length - pad) : null;
}

function unpackWeChatPlaintextJson(unpadded: Buffer): Record<string, unknown> | null {
  if (unpadded.length < WECHAT_HEADER_BYTES) return null;
  const msgLen = unpadded.readUInt32BE(WECHAT_RANDOM_PREFIX_BYTES);
  if (WECHAT_HEADER_BYTES + msgLen > unpadded.length) return null;
  const jsonText = unpadded
    .subarray(WECHAT_HEADER_BYTES, WECHAT_HEADER_BYTES + msgLen)
    .toString('utf8');
  try {
    const parsed: unknown = JSON.parse(jsonText);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function decryptWeChatPayload(
  aesKey: string,
  encryptBase64: string,
): { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string } {
  const keyBuf = decodeAesKey(aesKey);
  if (!keyBuf) return { ok: false, reason: 'invalid_aes_key' };

  const cipherBuf = Buffer.from(encryptBase64, 'base64');
  if (cipherBuf.length === 0 || cipherBuf.length % AES_BLOCK_SIZE !== 0) {
    return { ok: false, reason: 'invalid_ciphertext_length' };
  }

  let padded: Buffer;
  try {
    const iv = keyBuf.subarray(0, AES_IV_BYTES);
    const decipher = createDecipheriv('aes-256-cbc', keyBuf, iv);
    decipher.setAutoPadding(false);
    padded = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
  } catch {
    return { ok: false, reason: 'decrypt_error' };
  }

  const unpadded = stripAndVerifyPkcs7Padding(padded);
  if (!unpadded) return { ok: false, reason: 'invalid_padding' };

  const payload = unpackWeChatPlaintextJson(unpadded);
  if (!payload) return { ok: false, reason: 'invalid_plaintext_json' };
  return { ok: true, payload };
}

function isBodyPrimitive(value: unknown): boolean {
  return (
    value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean'
  );
}

function measureBodyValueBytes(value: unknown, remaining: number): number | null {
  if (typeof value === 'string') {
    if (value.length > remaining) return null;
    const bytes = Buffer.byteLength(value, 'utf8');
    return bytes <= remaining ? bytes : null;
  }
  if (isBodyPrimitive(value)) {
    return 16 <= remaining ? 16 : null;
  }
  return null;
}

function isPlainBodyWithinLimit(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);
  if (keys.length > MAX_AD_CALLBACK_BODY_KEYS) return false;
  let remaining = MAX_AD_CALLBACK_BODY_BYTES;
  for (const key of keys) {
    if (key.length > remaining) return false;
    remaining -= Buffer.byteLength(key, 'utf8');
    if (remaining < 0) return false;
    const valueBytes = measureBodyValueBytes(record[key], remaining);
    if (valueBytes === null) return false;
    remaining -= valueBytes;
  }
  return true;
}

function decodeBodyString(body: string, isBase64Encoded: boolean): string | null {
  if (body.length > MAX_AD_CALLBACK_BODY_BYTES) return null;
  if (Buffer.byteLength(body, 'utf8') > MAX_AD_CALLBACK_BODY_BYTES) return null;
  if (!isBase64Encoded) return body;
  const decoded = Buffer.from(body, 'base64');
  if (decoded.length > MAX_AD_CALLBACK_BODY_BYTES) return null;
  return decoded.toString('utf8');
}

function parseJsonRequestBody(
  body: unknown,
  isBase64Encoded: boolean,
): Record<string, unknown> | null {
  if (body === undefined || body === null) return {};
  if (isPlainRecord(body)) return isPlainBodyWithinLimit(body) ? body : null;
  if (typeof body !== 'string') return null;
  const raw = decodeBodyString(body, isBase64Encoded);
  if (raw === null) return null;
  if (raw.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractGetEnvelope(event: HttpCallbackEvent): EnvelopeResult<GetEnvelope> {
  const query = isPlainRecord(event.queryStringParameters) ? event.queryStringParameters : {};
  const signature = pickSignature(query.signature);
  const timestamp = pickBoundedNonEmptyString(MAX_TIMESTAMP_LENGTH, query.timestamp);
  const nonce = pickBoundedNonEmptyString(MAX_NONCE_LENGTH, query.nonce);
  const echostr = pickBoundedNonEmptyString(MAX_ECHOSTR_LENGTH, query.echostr);
  if (
    signature.status === 'ok' &&
    timestamp.status === 'ok' &&
    nonce.status === 'ok' &&
    echostr.status === 'ok'
  ) {
    return {
      ok: true,
      value: {
        signature: signature.value,
        timestamp: timestamp.value,
        nonce: nonce.value,
        echostr: echostr.value,
      },
    };
  }
  return {
    ok: false,
    reason: firstFieldError(signature, timestamp, nonce, echostr) ?? 'missing_params',
  };
}

function extractPostEnvelope(event: HttpCallbackEvent): EnvelopeResult<PostEnvelope> {
  const query = isPlainRecord(event.queryStringParameters) ? event.queryStringParameters : {};
  const body = parseJsonRequestBody(event.body, event.isBase64Encoded === true);
  if (!body) return { ok: false, reason: 'invalid_body' };

  const signature = pickSignature(
    query.msg_signature,
    query.signature,
    body.msg_signature,
    body.signature,
  );
  const timestamp = pickBoundedNonEmptyString(
    MAX_TIMESTAMP_LENGTH,
    query.timestamp,
    body.timestamp,
  );
  const nonce = pickBoundedNonEmptyString(MAX_NONCE_LENGTH, query.nonce, body.nonce);
  const encrypt = pickBoundedNonEmptyString(
    MAX_ENCRYPT_LENGTH,
    body.encrypt,
    body.Encrypt,
    query.encrypt,
    query.Encrypt,
  );
  if (
    signature.status === 'ok' &&
    timestamp.status === 'ok' &&
    nonce.status === 'ok' &&
    encrypt.status === 'ok'
  ) {
    return {
      ok: true,
      value: {
        signature: signature.value,
        timestamp: timestamp.value,
        nonce: nonce.value,
        encrypt: encrypt.value,
      },
    };
  }
  return {
    ok: false,
    reason: firstFieldError(signature, timestamp, nonce, encrypt) ?? 'missing_params',
  };
}

function extractAdGrantId(customData: unknown): string | null {
  if (isPlainRecord(customData)) {
    return pickNonEmptyString(customData.adGrantId);
  }
  if (typeof customData !== 'string') return null;
  const trimmed = customData.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith('{')) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? pickNonEmptyString(parsed.adGrantId) : null;
  } catch {
    return null;
  }
}

function extractCallbackFields(payload: Record<string, unknown>): ExtractedCallbackFields | null {
  const transactionId = pickNonEmptyString(payload.transaction_id);
  const playerId = pickNonEmptyString(payload.user_id);
  const adGrantId = extractAdGrantId(payload.custom_data);
  if (!transactionId || !playerId || !adGrantId) return null;
  return { adGrantId, playerId, transactionId };
}

function handleGetVerification(
  event: HttpCallbackEvent,
  config: AdCallbackConfig,
): AdCallbackHttpResponse {
  if (config.token.length === 0) {
    logCallback('error', 'ad_callback_misconfigured', { method: 'GET', reason: 'missing_token' });
    return textResponse(403, 'forbidden');
  }
  const envelope = extractGetEnvelope(event);
  if (!envelope.ok) {
    logCallback('warn', 'ad_callback_verify_failed', { method: 'GET', reason: envelope.reason });
    return textResponse(403, 'forbidden');
  }
  const { signature, timestamp, nonce, echostr } = envelope.value;
  if (!verifySignatureConstantTime([config.token, timestamp, nonce], signature)) {
    logCallback('warn', 'ad_callback_verify_failed', {
      method: 'GET',
      reason: 'invalid_signature',
    });
    return textResponse(403, 'forbidden');
  }
  return textResponse(200, echostr);
}

async function handlePostCallback(
  event: HttpCallbackEvent,
  config: AdCallbackConfig,
  deps: Pick<AdCallbackHandlerDeps, 'trade' | 'now'>,
): Promise<AdCallbackHttpResponse> {
  if (config.token.length === 0 || config.aesKey.length === 0) {
    logCallback('error', 'ad_callback_misconfigured', {
      method: 'POST',
      reason: 'missing_credentials',
    });
    return textResponse(403, 'forbidden');
  }
  const envelope = extractPostEnvelope(event);
  if (!envelope.ok) {
    logCallback('warn', 'ad_callback_verify_failed', { method: 'POST', reason: envelope.reason });
    return textResponse(403, 'forbidden');
  }
  const { signature, timestamp, nonce, encrypt } = envelope.value;
  const validSig = verifySignatureConstantTime(
    [config.token, timestamp, nonce, encrypt],
    signature,
  );
  if (!validSig) {
    logCallback('warn', 'ad_callback_verify_failed', {
      method: 'POST',
      reason: 'invalid_signature',
    });
    return textResponse(403, 'forbidden');
  }
  const decrypted = decryptWeChatPayload(config.aesKey, encrypt);
  if (!decrypted.ok) {
    logCallback('error', 'ad_callback_decrypt_failed', { reason: decrypted.reason });
    return textResponse(403, 'forbidden');
  }
  const fields = extractCallbackFields(decrypted.payload);
  if (!fields) {
    logCallback('warn', 'ad_callback_invalid_payload', { reason: 'missing_required_fields' });
    return jsonValidResponse(false);
  }
  const outcome = await deps.trade.verifyAdCallback({
    adGrantId: fields.adGrantId,
    playerId: fields.playerId,
    transactionId: fields.transactionId,
    nowMs: deps.now(),
  });
  if (outcome.status === 'rejected') {
    logCallback('warn', 'ad_callback_rejected', {
      reason: outcome.reason,
      adGrantId: fields.adGrantId,
    });
    return jsonValidResponse(false);
  }
  return jsonValidResponse(true);
}

/** 创建微信激励视频 SSV HTTP 回调处理器（GET 验签回显 + POST 验签解密单文档确认）。 */
export function createAdCallbackHandler(deps: AdCallbackHandlerDeps): AdCallbackHandler {
  const getConfig = deps.getConfig ?? readDefaultAdCallbackConfig;

  return async (rawEvent: unknown): Promise<AdCallbackHttpResponse> => {
    if (!isPlainRecord(rawEvent) || typeof rawEvent.httpMethod !== 'string') {
      return textResponse(403, 'forbidden');
    }
    const event = rawEvent as unknown as HttpCallbackEvent;
    const method = event.httpMethod.toUpperCase();
    const config = getConfig();
    if (method === 'GET') {
      return handleGetVerification(event, config);
    }
    if (method === 'POST') {
      try {
        return await handlePostCallback(event, config, deps);
      } catch (error) {
        logCallback('error', 'ad_callback_internal_error', {
          message: error instanceof Error ? error.message : String(error),
        });
        return jsonValidResponse(false, 500);
      }
    }
    return textResponse(405, 'method not allowed');
  };
}
