// game 云函数在云端应有的设置。打包脚本和部署脚本都从这里读，两边不会写成不同的值。
// 超时和定时触发器写在 cloud/config.json，Node 版本和打包目标写在这里。
// 说明见 .docs/decisions/0020-cloud-function-deploy-check.md。
import { readFileSync } from 'node:fs';

export const FUNCTION_NAME = 'game';

// 云端的 Node 版本和 esbuild 的打包目标必须是同一个大版本，要一起调整。
export const CLOUD_RUNTIME = 'Nodejs16.13';
export const BUNDLE_TARGET = 'node16';

const CONFIG_URL = new URL('../cloud/config.json', import.meta.url);

/** 读出云端应有的 Node 版本、超时（秒）和定时触发器。 */
export function readExpectedFunction() {
  const { timeout, triggers } = JSON.parse(readFileSync(CONFIG_URL, 'utf8'));
  return {
    runtime: CLOUD_RUNTIME,
    timeout,
    triggers: triggers.map(({ name, type, config }) => ({ name, type, cron: config })),
  };
}
