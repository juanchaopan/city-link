import { randomBytes, randomUUID } from 'node:crypto';
import { generateInviteCodeFromBytes, type IdGenerator } from '../../modules/shared';

/** 云函数运行环境使用的 UUID 生成器。 */
export const cloudbaseGenerateId: IdGenerator = () => randomUUID();

/** 云函数运行环境使用的 12 位加密安全随机邀请码生成器（无模偏差）。 */
export const cloudbaseGenerateInviteCode: IdGenerator = () =>
  generateInviteCodeFromBytes((size) => randomBytes(size));
