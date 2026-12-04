import { cloud } from './cloud';

export interface CloudCallContext {
  openid: string;
  source: string;
}

/** 读取云函数调用上下文的 openid 与调用来源（定时触发器无 openid 且 SOURCE 为 wx_trigger）。 */
export function currentCallContext(): CloudCallContext {
  const ctx = cloud.getWXContext() as { OPENID?: string; SOURCE?: string };
  return {
    openid: ctx.OPENID ?? '',
    source: ctx.SOURCE ?? '',
  };
}
