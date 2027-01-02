// 运营管理通道传输层：按优先级支持 --memory 本地演练、OPS_ENDPOINT_URL HTTP POST 与默认云函数直调。
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { signAdminRequest } from './sign.mjs';

export const DEFAULT_OPS_HTTP_TIMEOUT_MS = 10_000;

const SERVER_DIR_URL = new URL('../../apps/server/', import.meta.url);
const SERVER_PACKAGE_URL = new URL('../../apps/server/package.json', import.meta.url);
const SERVER_MEMORY_ENTRY_URL = new URL('../../apps/server/src/memory.ts', import.meta.url);

let cachedMemoryModulePromise = null;

function redactSecrets(text, secrets) {
  let result = String(text ?? '');
  for (const item of secrets) {
    if (typeof item === 'string' && item.length > 0) {
      result = result.replaceAll(item, '[REDACTED]');
    }
  }
  return result;
}

function readRequiredSecret(env) {
  const secret = typeof env.ADMIN_HMAC_SECRET === 'string' ? env.ADMIN_HMAC_SECRET.trim() : '';
  if (secret.length === 0) {
    throw new Error('缺少环境变量 ADMIN_HMAC_SECRET，无法调用远端运营管理通道');
  }
  return secret;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** 校验并规范化 OPS_ENDPOINT_URL：支持直接传完整 `/ops` 地址或基础域名（自动补 `/ops`）；非本机地址强制 https。 */
export function resolveOpsEndpointUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('环境变量 OPS_ENDPOINT_URL 不是合法的 HTTP/HTTPS 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('环境变量 OPS_ENDPOINT_URL 必须使用 http 或 https 协议');
  }
  if (parsed.protocol === 'http:' && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error(
      '环境变量 OPS_ENDPOINT_URL 仅允许对本机回环地址使用 http 协议，远端地址必须使用 https',
    );
  }
  if (!/\/ops\/?$/.test(parsed.pathname)) {
    const basePath = parsed.pathname.replace(/\/+$/, '');
    parsed.pathname = `${basePath}/ops`;
  }
  return parsed.toString();
}

async function loadLocalMemoryModule() {
  if (!cachedMemoryModulePromise) {
    cachedMemoryModulePromise = (async () => {
      const requireFromServer = createRequire(SERVER_PACKAGE_URL);
      const esbuild = requireFromServer('esbuild');
      const built = await esbuild.build({
        entryPoints: [fileURLToPath(SERVER_MEMORY_ENTRY_URL)],
        absWorkingDir: fileURLToPath(SERVER_DIR_URL),
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        target: 'node24',
      });
      const code = built.outputFiles[0]?.text;
      if (!code) {
        throw new Error('无法构建本地内存后端模块');
      }
      const encoded = Buffer.from(code, 'utf8').toString('base64');
      return import(`data:text/javascript;base64,${encoded}`);
    })();
  }
  return cachedMemoryModulePromise;
}

async function invokeMemoryTransport(payload, options) {
  const secret = options.memorySecret ?? randomBytes(24).toString('hex');
  const signed = signAdminRequest(payload, {
    secret,
    timestamp: options.now ? options.now() : undefined,
    nonce: options.nonce,
  });
  if (typeof options.memoryInvoke === 'function') {
    return options.memoryInvoke(signed);
  }
  const { createMemoryServer } = await loadLocalMemoryModule();
  const server = createMemoryServer({
    pregenerateInitialRegion: false,
    adminHmacSecret: secret,
  });
  const originalInfo = console.info;
  console.info = () => undefined;
  try {
    return await server.callAdmin(signed);
  } finally {
    console.info = originalInfo;
  }
}

function toSafeHttpError(error, timeoutMs, sensitive) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new Error(`请求运营管理接口超时（${Math.round(timeoutMs / 1_000)} 秒）`);
  }
  const safeMsg = redactSecrets(error instanceof Error ? error.message : String(error), sensitive);
  return new Error(`请求运营管理接口失败：${safeMsg}`);
}

function toSafeCloudError(error, sensitive) {
  const safeMsg = redactSecrets(error instanceof Error ? error.message : String(error), sensitive);
  return new Error(`云函数直调管理通道失败：${safeMsg}`);
}

async function parseHttpJsonResponse(response) {
  if (!response.ok) {
    throw new Error(`运营管理接口返回 HTTP ${response.status}`);
  }
  try {
    return JSON.parse(await response.text());
  } catch {
    throw new Error('运营管理接口返回了非法的 JSON 响应');
  }
}

function collectUrlSecrets(rawUrl) {
  const parsed = new URL(rawUrl);
  const secrets = [];
  if (parsed.search.length > 0) {
    secrets.push(parsed.search);
    const rawQuery = parsed.search.slice(1);
    if (rawQuery.length > 0) secrets.push(rawQuery);
  }
  if (parsed.password.length > 0) {
    secrets.push(parsed.password);
    try {
      const decoded = decodeURIComponent(parsed.password);
      if (decoded.length > 0) secrets.push(decoded);
    } catch {
      // 忽略非标准百分比编码
    }
  }
  return secrets;
}

async function invokeHttpTransport(payload, { endpointUrl, secret, options }) {
  const url = resolveOpsEndpointUrl(endpointUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_OPS_HTTP_TIMEOUT_MS;
  const fetchImpl = options.fetchImpl ?? fetch;
  const signed = signAdminRequest(payload, {
    secret,
    timestamp: options.now ? options.now() : undefined,
    nonce: options.nonce,
  });
  const sensitive = [secret, signed.adminAuth.signature, ...collectUrlSecrets(url)];

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(signed),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw toSafeHttpError(error, timeoutMs, sensitive);
  }
  return parseHttpJsonResponse(response);
}

async function defaultConnectWechat() {
  const mod = await import('../../scripts/wechat.mjs');
  return mod.connectWechat();
}

async function invokeCloudTransport(payload, { secret, options }) {
  const signed = signAdminRequest(payload, {
    secret,
    timestamp: options.now ? options.now() : undefined,
    nonce: options.nonce,
  });
  const sensitive = [secret, signed.adminAuth.signature];
  const connect = options.connectWechat ?? defaultConnectWechat;
  try {
    const { gameFunction } = await connect();
    return await gameFunction.api.invokeFunction(signed);
  } catch (error) {
    throw toSafeCloudError(error, sensitive);
  }
}

/** 按设计 §8 优先级发送 HMAC 签名运营请求：--memory -> OPS_ENDPOINT_URL -> 云函数直调。 */
export async function sendOpsRequest(payload, options = {}) {
  if (options.memory === true) {
    return invokeMemoryTransport(payload, options);
  }
  const env = options.env ?? process.env;
  const secret = readRequiredSecret(env);
  const endpointUrl = typeof env.OPS_ENDPOINT_URL === 'string' ? env.OPS_ENDPOINT_URL.trim() : '';
  if (endpointUrl.length > 0) {
    return invokeHttpTransport(payload, { endpointUrl, secret, options });
  }
  return invokeCloudTransport(payload, { secret, options });
}
