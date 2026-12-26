#!/usr/bin/env node
// 发布到微信：部署 game 云函数，再把小游戏上传为体验版。提审和发布由维护者在微信后台操作。
// 由 /deploy production 手动触发 .github/workflows/deploy.yml，通过 task deploy 运行，运行前要先 task build。
// 上传代码前核对云函数的设置，不存在时新建；上传后设置并核对定时触发器。
// 说明见 .docs/decisions/0007-deployment-and-environments.md 和 0020-cloud-function-deploy-check.md。
// 环境变量：RELEASE_VERSION 版本号；MINIPROGRAM_PRIVATE_KEY_PATH 微信代码上传密钥的路径。
import ci from 'miniprogram-ci';
import { uploadFunctionCode } from '../apps/server/scripts/cloud-function-api.mjs';
import { FUNCTION_NAME } from '../apps/server/scripts/expected-function.mjs';
import { prepareFunction, syncTriggers } from '../apps/server/scripts/function-deploy.mjs';
import { runCli } from '../apps/server/scripts/run-cli.mjs';
import { connectWechat, requiredEnv } from './wechat.mjs';

const FUNCTION_DIR = `apps/server/dist/${FUNCTION_NAME}`;

await runCli(async () => {
  const version = requiredEnv('RELEASE_VERSION').replace(/^v/, '');
  const { project, cloudEnv, gameFunction } = await connectWechat();

  await prepareFunction(gameFunction);

  // 云函数的依赖已经打进 index.js，云端不需要再安装。
  await uploadFunctionCode({
    project,
    env: cloudEnv,
    name: FUNCTION_NAME,
    path: FUNCTION_DIR,
    remoteNpmInstall: false,
  });
  console.log(`云函数 ${FUNCTION_NAME} 已部署到 ${cloudEnv}`);

  await syncTriggers(gameFunction);

  await ci.upload({
    project,
    version,
    desc: `v${version}`,
    setting: { es6: false, minify: false },
  });
  console.log(`体验版 ${version} 已上传`);
  console.log('云调用权限没有查询接口，请按 README「云调用权限」一节人工核对。');
});
