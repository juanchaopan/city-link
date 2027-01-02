import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { OpsAlertItem } from '@city-link/protocol';
import type { AlertNotifier } from '../../modules/ops/repository/ops-repository';

const DEFAULT_WEBHOOK_TIMEOUT_MS = 500;

export interface CloudbaseAlertNotifierOptions {
  getWebhookUrl?: () => string;
  timeoutMs?: number;
}

function readDefaultWebhookUrl(): string {
  return process.env.OPS_ALERT_WEBHOOK_URL?.trim() ?? '';
}

function parseAllowedWebhookUrl(rawUrl: string): URL | null {
  if (rawUrl.length === 0) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function buildWebhookPayload(alert: OpsAlertItem): string {
  const title = `[CityLink][${alert.severity.toUpperCase()}] ${alert.kind}`;
  const content = `${title}\n${alert.message}\n(id=${alert.id}, count=${String(alert.count)})`;
  return JSON.stringify({
    msgtype: 'text',
    text: { content },
    title,
    alert: {
      id: alert.id,
      kind: alert.kind,
      severity: alert.severity,
      message: alert.message,
      count: alert.count,
      firstSeenAt: alert.firstSeenAt,
      lastSeenAt: alert.lastSeenAt,
      ...(alert.metrics ? { metrics: alert.metrics } : {}),
    },
  });
}

function logWebhookFailure(host: string, alertId: string, reason: string): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'ops_alert_webhook_failed',
      host,
      alertId,
      reason,
    }),
  );
}

function postWebhookJson(url: URL, body: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const bodyBytes = Buffer.byteLength(body, 'utf8');
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      if (err) reject(err);
      else resolve();
    };

    const req = transport(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(bodyBytes),
        },
      },
      (res) => {
        res.resume();
        const status = res.statusCode ?? 0;
        res.on('end', () => {
          if (status >= 200 && status < 300) {
            finish();
          } else {
            finish(new Error(`http_status_${String(status)}`));
          }
        });
      },
    );

    const guardTimer = setTimeout(() => {
      req.destroy(new Error('webhook_timeout'));
      finish(new Error('webhook_timeout'));
    }, timeoutMs);
    guardTimer.unref();

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('webhook_timeout'));
    });
    req.on('error', (error) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
    req.write(body, 'utf8');
    req.end();
  });
}

/** 云开发告警 Webhook 推送器（基于 Node 16 原生 http/https，硬超时 500 ms，失败仅记脱敏日志绝不抛错）。 */
export function createCloudbaseAlertNotifier(
  options: CloudbaseAlertNotifierOptions = {},
): AlertNotifier {
  const getWebhookUrl = options.getWebhookUrl ?? readDefaultWebhookUrl;
  const timeoutMs = Math.max(50, Math.trunc(options.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS));

  return {
    async notify(alert: OpsAlertItem): Promise<void> {
      const parsed = parseAllowedWebhookUrl(getWebhookUrl().trim());
      if (!parsed) return;
      try {
        await postWebhookJson(parsed, buildWebhookPayload(alert), timeoutMs);
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'unknown_error';
        logWebhookFailure(parsed.host, alert.id, reason);
      }
    },
  };
}
