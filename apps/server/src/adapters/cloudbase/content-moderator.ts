import type {
  ContentModerator,
  ModerationOutcome,
} from '../../modules/identity/repository/identity-repository';
import { cloud } from './cloud';

const MSG_SEC_SCENE_COMMENT = 2;
const MSG_SEC_VERSION = 2;
const RISKY_ERR_CODE = 87014;

interface MsgSecCheckResponse {
  errCode?: number;
  result?: {
    suggest?: string;
  };
}

interface SecurityOpenApi {
  security?: {
    msgSecCheck?: (params: {
      openid: string;
      scene: number;
      version: number;
      content: string;
    }) => Promise<MsgSecCheckResponse>;
  };
}

function interpretModerationResponse(response: MsgSecCheckResponse): ModerationOutcome {
  if (response.errCode === RISKY_ERR_CODE) return 'reject';
  if (response.errCode !== undefined && response.errCode !== 0) return 'unavailable';
  const suggest = response.result?.suggest;
  if (suggest === 'pass') return 'pass';
  if (suggest === 'risky' || suggest === 'review') return 'reject';
  return 'unavailable';
}

function isRiskyModerationError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  return record.errCode === RISKY_ERR_CODE || record.errcode === RISKY_ERR_CODE;
}

/** 微信云开发文本内容安全检查适配器（security.msgSecCheck v2, scene=2）。 */
export function createCloudbaseContentModerator(): ContentModerator {
  return {
    async checkText(openid, text) {
      const openapi = (cloud as unknown as { openapi?: SecurityOpenApi }).openapi;
      const checkFn = openapi?.security?.msgSecCheck;
      if (!checkFn) return 'unavailable';

      try {
        const response = await checkFn({
          openid,
          scene: MSG_SEC_SCENE_COMMENT,
          version: MSG_SEC_VERSION,
          content: text,
        });
        return interpretModerationResponse(response);
      } catch (error) {
        return isRiskyModerationError(error) ? 'reject' : 'unavailable';
      }
    },
  };
}
