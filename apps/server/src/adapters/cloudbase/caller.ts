import { cloud } from './cloud';

/** 调用者的 openid。定时触发器没有用户，返回空字符串。 */
export function currentOpenid(): string {
  return cloud.getWXContext().OPENID ?? '';
}
