import { randomUUID } from 'node:crypto';
import type { IdGenerator } from '../../modules/shared';

/** 云函数运行环境使用的 UUID 生成器。 */
export const cloudbaseGenerateId: IdGenerator = () => randomUUID();
