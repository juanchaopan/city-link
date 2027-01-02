import {
  isSupportedProtocolVersion,
  MIN_PROTOCOL_VERSION,
  opsAdminRequestSchema,
  requestEnvelopeSchema,
  type ErrorCode,
  type GameResponse,
  type OpsAdminRequest,
} from '@city-link/protocol';
import type { OpsService } from '../modules/ops';
import { isAppError, utf8ByteLength } from '../modules/shared';
import type { AdminAuthVerifier } from './admin-auth';

const ADMIN_HTTP_PATH_PATTERN = /\/ops\/?$/;
const SAFE_LOG_ACTION_PATTERN = /^[a-zA-Z0-9._-]{1,48}$/;
const JSON_HEADERS: Record<string, string> = { 'content-type': 'application/json' };
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** HTTP `POST /ops` 请求体 UTF-8 字节上限（64 KB）。 */
export const MAX_ADMIN_HTTP_BODY_BYTES = 64 * 1024;

export interface AdminCaller {
  openid: string;
  requestId: string;
}

export interface AdminHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export type AdminHandler = (event: unknown, caller: AdminCaller) => Promise<GameResponse>;
export type AdminHttpHandler = (event: unknown, caller: AdminCaller) => Promise<AdminHttpResponse>;

export interface AdminRouterDeps {
  ops: OpsService;
  verifier: AdminAuthVerifier;
  now: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 识别无 openid 的云函数直调管理事件（携带非空 adminAuth 字段）。 */
export function isAdminDirectEvent(event: unknown): boolean {
  if (!isPlainRecord(event)) return false;
  return 'adminAuth' in event && event.adminAuth !== undefined && event.adminAuth !== null;
}

/** 识别云开发 HTTP 访问服务转发的 `POST /ops` 管理请求事件。 */
export function isAdminHttpEvent(event: unknown): boolean {
  if (!isPlainRecord(event)) return false;
  if (typeof event.httpMethod !== 'string' || event.httpMethod.toUpperCase() !== 'POST') {
    return false;
  }
  if (typeof event.path !== 'string') return false;
  const withoutQuery = event.path.split('?')[0] ?? '';
  return ADMIN_HTTP_PATH_PATTERN.test(withoutQuery);
}

function failure(code: ErrorCode, requestId: string): GameResponse {
  return { ok: false, code, requestId };
}

function jsonHttpResponse(statusCode: number, bodyObj: GameResponse): AdminHttpResponse {
  return {
    statusCode,
    headers: { ...JSON_HEADERS },
    body: JSON.stringify(bodyObj),
  };
}

function extractSafeAction(event: unknown): string {
  if (!isPlainRecord(event) || typeof event.action !== 'string') return 'unknown';
  return SAFE_LOG_ACTION_PATTERN.test(event.action) ? event.action : 'unknown';
}

function base64CharValue(ch: string, allowPad: boolean): number {
  if (allowPad && ch === '=') return 0;
  return BASE64_ALPHABET.indexOf(ch);
}

function decodeBase64Quad(cleaned: string, offset: number, out: number[]): boolean {
  const ch2 = cleaned.charAt(offset + 2);
  const ch3 = cleaned.charAt(offset + 3);
  const c0 = base64CharValue(cleaned.charAt(offset), false);
  const c1 = base64CharValue(cleaned.charAt(offset + 1), false);
  const c2 = base64CharValue(ch2, true);
  const c3 = base64CharValue(ch3, true);
  if ((c0 | c1 | c2 | c3) < 0) return false;
  const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
  out.push((triple >> 16) & 0xff);
  if (ch2 !== '=') out.push((triple >> 8) & 0xff);
  if (ch3 !== '=') out.push(triple & 0xff);
  return out.length <= MAX_ADMIN_HTTP_BODY_BYTES;
}

function decodeBase64ToBytes(encoded: string): Uint8Array | null {
  const cleaned = encoded.replace(/\s+/g, '');
  if (cleaned.length % 4 !== 0) return null;
  const out: number[] = [];
  for (let i = 0; i < cleaned.length; i += 4) {
    if (!decodeBase64Quad(cleaned, i, out)) return null;
  }
  return new Uint8Array(out);
}

function readByte(bytes: Uint8Array, index: number): number {
  return bytes[index] ?? 0;
}

function decodeUtf8Step(bytes: Uint8Array, i: number): { text: string; advance: number } {
  const b0 = readByte(bytes, i);
  if (b0 < 0x80) return { text: String.fromCharCode(b0), advance: 1 };
  if ((b0 & 0xe0) === 0xc0) {
    const code = ((b0 & 0x1f) << 6) | (readByte(bytes, i + 1) & 0x3f);
    return { text: String.fromCharCode(code), advance: 2 };
  }
  if ((b0 & 0xf0) === 0xe0) {
    const code =
      ((b0 & 0x0f) << 12) |
      ((readByte(bytes, i + 1) & 0x3f) << 6) |
      (readByte(bytes, i + 2) & 0x3f);
    return { text: String.fromCharCode(code), advance: 3 };
  }
  const cp =
    (((b0 & 0x07) << 18) |
      ((readByte(bytes, i + 1) & 0x3f) << 12) |
      ((readByte(bytes, i + 2) & 0x3f) << 6) |
      (readByte(bytes, i + 3) & 0x3f)) -
    0x10000;
  return { text: String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)), advance: 4 };
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8').decode(bytes);
  }
  let result = '';
  for (let i = 0; i < bytes.length;) {
    const step = decodeUtf8Step(bytes, i);
    result += step.text;
    i += step.advance;
  }
  return result;
}

type ParseHttpBodyResult =
  { ok: true; payload: Record<string, unknown> } | { ok: false; statusCode: 400 | 413 };

function parseAdminHttpBody(event: Record<string, unknown>): ParseHttpBodyResult {
  const { body, isBase64Encoded } = event;
  if (isPlainRecord(body)) {
    const serialized = JSON.stringify(body);
    if (utf8ByteLength(serialized) > MAX_ADMIN_HTTP_BODY_BYTES) {
      return { ok: false, statusCode: 413 };
    }
    return { ok: true, payload: body };
  }
  if (typeof body !== 'string') return { ok: false, statusCode: 400 };

  let rawText: string;
  if (isBase64Encoded === true) {
    const maxEncodedLen = Math.ceil((MAX_ADMIN_HTTP_BODY_BYTES * 4) / 3) + 16;
    if (body.length > maxEncodedLen) return { ok: false, statusCode: 413 };
    const decoded = decodeBase64ToBytes(body);
    if (!decoded) return { ok: false, statusCode: 413 };
    rawText = decodeUtf8Bytes(decoded);
  } else {
    if (utf8ByteLength(body) > MAX_ADMIN_HTTP_BODY_BYTES) {
      return { ok: false, statusCode: 413 };
    }
    rawText = body;
  }

  try {
    const parsed: unknown = JSON.parse(rawText);
    return isPlainRecord(parsed) ? { ok: true, payload: parsed } : { ok: false, statusCode: 400 };
  } catch {
    return { ok: false, statusCode: 400 };
  }
}

async function dispatchAdminAction(ops: OpsService, request: OpsAdminRequest): Promise<unknown> {
  switch (request.action) {
    case 'ops.getStatus':
      return ops.getAdminStatus();
    case 'ops.setSwitch':
      return ops.setOpsSwitch(request.key, request.value);
    case 'ops.setBudget':
      return ops.setBudgetConfig({
        month: request.month,
        adRevenueFen: request.adRevenueFen,
        manualCapOverrideFen: request.manualCapOverrideFen,
      });
    case 'ops.setFreeEnv':
      return ops.setFreeEnvConfig({
        plan: request.plan,
        expiresAt: request.expiresAt,
        remindDaysBefore: request.remindDaysBefore,
      });
    case 'ops.ackAlerts':
      return ops.acknowledgeAlerts({ alertIds: request.alertIds, all: request.all });
    case 'ops.retryJob':
      return ops.retryFailedJob(request.jobId);
    case 'ops.runCostCheck':
      return ops.runManualCostCheck({
        beijingDate: request.beijingDate,
        force: request.force,
      });
  }
}

function logAdminRequest(params: {
  requestId: string;
  action: string;
  actor: string;
  response: GameResponse;
  durationMs: number;
}): void {
  console.info(
    JSON.stringify({
      level: 'info',
      event: 'ops_admin_request',
      requestId: params.requestId,
      action: params.action,
      actor: params.actor,
      ok: params.response.ok,
      ...(params.response.ok ? {} : { code: params.response.code }),
      durationMs: params.durationMs,
    }),
  );
}

function checkAdminProtocolEnvelope(payload: Record<string, unknown>): ErrorCode | null {
  const envelope = requestEnvelopeSchema.safeParse(payload);
  if (!envelope.success) return 'BAD_REQUEST';
  if (envelope.data.protocolVersion < MIN_PROTOCOL_VERSION) return 'CLIENT_OUTDATED';
  if (!isSupportedProtocolVersion(envelope.data.protocolVersion)) return 'BAD_REQUEST';
  return null;
}

async function routeAdminPayload(
  payload: unknown,
  caller: AdminCaller,
  deps: AdminRouterDeps,
): Promise<{ action: string; actor: string; response: GameResponse }> {
  const action = extractSafeAction(payload);
  if (caller.openid.trim().length > 0) {
    return { action, actor: 'player', response: failure('FORBIDDEN', caller.requestId) };
  }
  if (!isPlainRecord(payload)) {
    return { action, actor: 'unknown', response: failure('BAD_REQUEST', caller.requestId) };
  }

  const envelopeError = checkAdminProtocolEnvelope(payload);
  if (envelopeError) {
    return { action, actor: 'unknown', response: failure(envelopeError, caller.requestId) };
  }

  const auth = deps.verifier.verify(payload, deps.now());
  if (!auth.ok) {
    return { action, actor: 'unknown', response: failure(auth.code, caller.requestId) };
  }

  const rawAction = typeof payload.action === 'string' ? payload.action : '';
  if (auth.actor !== 'admin' || !rawAction.startsWith('ops.')) {
    return { action, actor: auth.actor, response: failure('FORBIDDEN', caller.requestId) };
  }

  const parsed = opsAdminRequestSchema.safeParse(payload);
  if (!parsed.success) {
    return { action, actor: auth.actor, response: failure('BAD_REQUEST', caller.requestId) };
  }

  const data = await dispatchAdminAction(deps.ops, parsed.data);
  return {
    action: parsed.data.action,
    actor: auth.actor,
    response: { ok: true, data, requestId: caller.requestId },
  };
}

/** 创建无 openid HMAC 管理通道处理器（同时支持云函数直调与 HTTP `POST /ops`）。 */
export function createAdminRouter(deps: AdminRouterDeps): {
  handleAdmin: AdminHandler;
  handleAdminHttp: AdminHttpHandler;
} {
  const handleAdmin: AdminHandler = async (event, caller) => {
    const startMs = deps.now();
    let action = extractSafeAction(event);
    let actor = 'unknown';
    let response: GameResponse;
    try {
      const outcome = await routeAdminPayload(event, caller, deps);
      action = outcome.action;
      actor = outcome.actor;
      response = outcome.response;
    } catch (error) {
      if (isAppError(error)) {
        response = failure(error.code, caller.requestId);
      } else {
        console.error(
          JSON.stringify({
            level: 'error',
            event: 'ops_admin_error',
            requestId: caller.requestId,
            action,
            actor,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        response = failure('INTERNAL', caller.requestId);
      }
    }
    const durationMs = Math.max(0, deps.now() - startMs);
    logAdminRequest({ requestId: caller.requestId, action, actor, response, durationMs });
    return response;
  };

  const handleAdminHttp: AdminHttpHandler = async (event, caller) => {
    if (caller.openid.trim().length > 0) {
      return jsonHttpResponse(403, failure('FORBIDDEN', caller.requestId));
    }
    if (!isPlainRecord(event)) {
      return jsonHttpResponse(400, failure('BAD_REQUEST', caller.requestId));
    }
    const parsedBody = parseAdminHttpBody(event);
    if (!parsedBody.ok) {
      return jsonHttpResponse(parsedBody.statusCode, failure('BAD_REQUEST', caller.requestId));
    }
    const response = await handleAdmin(parsedBody.payload, caller);
    return jsonHttpResponse(200, response);
  };

  return { handleAdmin, handleAdminHttp };
}
