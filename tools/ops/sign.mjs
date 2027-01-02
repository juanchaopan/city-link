// 运营管理通道 HMAC-SHA256 签名工具（零第三方依赖，与 apps/server/src/modules/shared/hmac.ts 严格逐字节一致）。
import { createHash, createHmac, randomBytes } from 'node:crypto';

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 按键名字典序递归稳定序列化 JSON（忽略对象值为 undefined 的键）。 */
export function canonicalJsonStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonStringify(item))).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(value[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

/** 构造管理通道 HMAC 签名原串（移除顶层 adminAuth 与 undefined 后计算规范 JSON 的 SHA-256）。 */
export function buildAdminSigningString(payload, { actor, timestamp, nonce, action }) {
  const cleanPayload = Object.create(null);
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'adminAuth' && value !== undefined) {
      cleanPayload[key] = value;
    }
  }
  const bodyHash = createHash('sha256')
    .update(canonicalJsonStringify(cleanPayload), 'utf8')
    .digest('hex');
  return `${actor}\n${String(timestamp)}\n${nonce}\n${action}\n${bodyHash}`;
}

/** 为无 openid 管理通道请求附加 HMAC-SHA256 `adminAuth`（校验密钥非空且绝不回显密钥值）。 */
export function signAdminRequest(payloadWithoutAuth, options = {}) {
  const trimmedSecret = typeof options.secret === 'string' ? options.secret.trim() : '';
  if (trimmedSecret.length === 0) {
    throw new Error('缺少有效的 ADMIN_HMAC_SECRET，无法签名管理请求');
  }
  if (
    !isPlainObject(payloadWithoutAuth) ||
    typeof payloadWithoutAuth.action !== 'string' ||
    payloadWithoutAuth.action.length === 0
  ) {
    throw new Error('管理请求缺少合法的 action 字段');
  }

  const actor = options.actor ?? 'admin';
  const timestamp = options.timestamp ?? Date.now();
  const nonce = options.nonce ?? randomBytes(12).toString('hex');
  const signingString = buildAdminSigningString(payloadWithoutAuth, {
    actor,
    timestamp,
    nonce,
    action: payloadWithoutAuth.action,
  });
  const signature = createHmac('sha256', trimmedSecret).update(signingString, 'utf8').digest('hex');

  const rest = { ...payloadWithoutAuth };
  delete rest.adminAuth;
  return {
    ...rest,
    adminAuth: { actor, timestamp, nonce, signature },
  };
}
