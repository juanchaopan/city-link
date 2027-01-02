import { adminAuthSchema } from '@city-link/protocol';
import { buildAdminSigningString, constantTimeEqualHex, hmacSha256Hex } from '../modules/shared';

export const ADMIN_AUTH_WINDOW_MS = 300_000;
export const MAX_ADMIN_NONCE_CACHE_ENTRIES = 4_096;

export type AdminAuthVerifyResult =
  | { ok: true; actor: string; timestamp: number; nonce: string }
  | { ok: false; code: 'UNAUTHORIZED'; reason: string };

export interface AdminAuthVerifier {
  verify(event: Record<string, unknown>, nowMs: number): AdminAuthVerifyResult;
}

export interface AdminAuthVerifierOptions {
  getSecret: () => string;
  windowMs?: number;
  maxNonceEntries?: number;
}

function logAuthFailure(reason: string, actor?: string): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'admin_auth_failed',
      reason,
      ...(actor ? { actor } : {}),
    }),
  );
}

function purgeExpiredNonces(cache: Map<string, number>, nowMs: number): void {
  for (const [nonce, expiresAt] of cache.entries()) {
    if (expiresAt <= nowMs) {
      cache.delete(nonce);
    }
  }
}

function recordVerifiedNonce(
  cache: Map<string, number>,
  nonce: string,
  expiresAt: number,
  maxEntries: number,
): void {
  while (cache.size >= maxEntries) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(nonce, expiresAt);
}

/** 创建带 ±5 分钟时间窗、有界防重放 nonce 缓存与常时间 HMAC-SHA256 验签的管理通道鉴权器。 */
export function createAdminAuthVerifier(options: AdminAuthVerifierOptions): AdminAuthVerifier {
  const windowMs = Math.max(1_000, Math.trunc(options.windowMs ?? ADMIN_AUTH_WINDOW_MS));
  const maxEntries = Math.max(
    1,
    Math.trunc(options.maxNonceEntries ?? MAX_ADMIN_NONCE_CACHE_ENTRIES),
  );
  const seenNonces = new Map<string, number>();

  return {
    verify(event, nowMs): AdminAuthVerifyResult {
      const secret = options.getSecret().trim();
      if (secret.length === 0) {
        logAuthFailure('secret_not_configured');
        return { ok: false, code: 'UNAUTHORIZED', reason: 'secret_not_configured' };
      }

      const parsedAuth = adminAuthSchema.safeParse(event.adminAuth);
      if (!parsedAuth.success) {
        logAuthFailure('invalid_admin_auth');
        return { ok: false, code: 'UNAUTHORIZED', reason: 'invalid_admin_auth' };
      }

      const { actor, timestamp, nonce, signature } = parsedAuth.data;
      const action = typeof event.action === 'string' ? event.action : '';
      if (action.length === 0) {
        logAuthFailure('missing_action', actor);
        return { ok: false, code: 'UNAUTHORIZED', reason: 'missing_action' };
      }

      if (Math.abs(nowMs - timestamp) > windowMs) {
        logAuthFailure('timestamp_out_of_window', actor);
        return { ok: false, code: 'UNAUTHORIZED', reason: 'timestamp_out_of_window' };
      }

      purgeExpiredNonces(seenNonces, nowMs);
      if (seenNonces.has(nonce)) {
        logAuthFailure('nonce_replayed', actor);
        return { ok: false, code: 'UNAUTHORIZED', reason: 'nonce_replayed' };
      }

      const signingString = buildAdminSigningString(event, { actor, timestamp, nonce, action });
      const expected = hmacSha256Hex(secret, signingString);
      if (!constantTimeEqualHex(expected, signature.toLowerCase())) {
        logAuthFailure('invalid_signature', actor);
        return { ok: false, code: 'UNAUTHORIZED', reason: 'invalid_signature' };
      }

      recordVerifiedNonce(seenNonces, nonce, timestamp + windowMs, maxEntries);
      return { ok: true, actor, timestamp, nonce };
    },
  };
}
