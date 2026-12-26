// 部署和核对共用的微信连接：读环境变量和 apps/client/config/wechat.json，用代码上传密钥连接云环境。
import { readFileSync } from 'node:fs';
import ci from 'miniprogram-ci';
import { connectCloudFunction } from '../apps/server/scripts/cloud-function-api.mjs';
import { FUNCTION_NAME, readExpectedFunction } from '../apps/server/scripts/expected-function.mjs';

const CLIENT_DIR = 'apps/client/dist/wx';

export function requiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

/** 返回上传用的项目、云环境 ID，以及核对 game 云函数需要的云接口和期望值。 */
export async function connectWechat() {
  const privateKeyPath = requiredEnv('MINIPROGRAM_PRIVATE_KEY_PATH');
  const { appId, cloudEnv } = JSON.parse(readFileSync('apps/client/config/wechat.json', 'utf8'));
  const project = new ci.Project({
    appid: appId,
    type: 'miniGame',
    projectPath: CLIENT_DIR,
    privateKeyPath,
    ignores: ['node_modules/**/*'],
  });
  const api = await connectCloudFunction({ project, env: cloudEnv, functionName: FUNCTION_NAME });
  return {
    project,
    cloudEnv,
    gameFunction: { api, expected: readExpectedFunction(), log: console.log },
  };
}
